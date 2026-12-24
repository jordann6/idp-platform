"""Offline tests: the live sequence of 2026-12-23 and every way a read can fail."""
import contextlib
import datetime as dt
import http.server
import io
import json
import os
import tempfile
import threading
import unittest
import unittest.mock
import urllib.error

import checker

T0 = dt.datetime(2026, 12, 23, 23, 58, 0, tzinfo=dt.timezone.utc)
SUB = "00000000-0000-0000-0000-000000000000"


def app(release="new", latest="web--2", ready="web--1", state="Succeeded", name="web"):
    return {"name": name, "tags": {"Release": release},
            "properties": {"latestRevisionName": latest, "latestReadyRevisionName": ready, "provisioningState": state}}


def at(seconds):
    return T0 + dt.timedelta(seconds=seconds)


class Judge(unittest.TestCase):
    def states(self, steps):
        old, seen = {}, []
        for seconds, item in steps:
            old = checker.build([item], old, at(seconds))
            seen.append(old["apps"]["web"]["state"])
        return seen

    def test_live_v1_rollout(self):
        # 23:36:24Z to 23:37:02Z on 2026-12-23, as az returned it.
        self.assertEqual(self.states([
            (0, app(latest="web--1", ready="web--1", state="InProgress")),
            (10, app(state="InProgress")),
            (15, app()),
            (38, app(ready="web--2")),
        ]), ["pending", "pending", "pending", "ready"])

    def test_broken_release_times_out(self):
        self.assertEqual(self.states([(0, app()), (599, app()), (600, app()), (900, app())]),
                         ["pending", "pending", "not-ready", "not-ready"])

    def test_late_revision_still_becomes_ready(self):
        self.assertEqual(self.states([(0, app()), (700, app()), (715, app(ready="web--2"))])[-1], "ready")

    def test_next_release_gets_its_own_time(self):
        self.assertEqual(self.states([(0, app()), (700, app()), (715, app(release="next"))]),
                         ["pending", "not-ready", "pending"])

    def test_missing_fields_are_never_ready(self):
        for change in ({"release": ""}, {"latest": "", "ready": ""}, {"state": None}, {"state": "Failed"}, {"state": "Canceled"}):
            item = app(**{"ready": "web--2", **change})
            self.assertEqual(checker.judge(item, None, T0)["state"], "pending", change)
        self.assertEqual(checker.judge({"name": "web"}, None, T0)["state"], "pending")

    def test_write_on_change_and_refresh(self):
        old = checker.build([app()], {}, T0)
        self.assertFalse(checker.should_write(old, checker.build([app()], old, at(15)), at(15)))
        self.assertTrue(checker.should_write(old, checker.build([app()], old, at(60)), at(60)))
        ready = checker.build([app(ready="web--2")], old, at(15))
        self.assertTrue(checker.should_write(old, ready, at(15)))


class Fake(http.server.BaseHTTPRequestHandler):
    def do(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        self.server.seen.append((self.command, self.path, body, self.headers.get("Authorization")))
        code, answer = self.server.answer(self.command, self.path, body)
        self.send_response(code)
        self.end_headers()
        self.wfile.write(json.dumps(answer).encode())
    do_GET = do_POST = do_PUT = do

    def log_message(self, *args):
        pass


class Round(unittest.TestCase):
    def setUp(self):
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.server.seen, self.pages, self.arm_code = [], [{"value": [app(ready="web--2")]}], 200
        self.config = {"metadata": {"resourceVersion": "7"}, "data": {}}
        self.server.answer = self.answer
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.dir = tempfile.TemporaryDirectory()
        for name, text in (("token", "kube"), ("azure", "assertion")):
            with open(os.path.join(self.dir.name, name), "w", encoding="utf-8") as handle:
                handle.write(text)
        env = {"AZURE_TENANT_ID": "tenant", "AZURE_CLIENT_ID": "client", "AZURE_SUBSCRIPTION_ID": SUB,
               "AZURE_RESOURCE_GROUP": "apps", "AZURE_FEDERATED_TOKEN_FILE": os.path.join(self.dir.name, "azure"),
               "AZURE_LOGIN_URL": self.base, "AZURE_ARM_URL": self.base,
               "KUBERNETES_API_URL": self.base, "SERVICE_ACCOUNT_DIR": self.dir.name}
        self.env, self.azure, self.state = env, checker.Azure(env), checker.State(env)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.dir.cleanup()

    def answer(self, method, path, body):
        if path.endswith("/token"):
            return 200, {"access_token": "arm", "expires_in": 3600}
        if path == checker.STATE_PATH:
            if method == "PUT":
                self.config = json.loads(body)
            return 200, self.config
        return self.arm_code, self.pages[1] if "page=2" in path else self.pages[0]

    def writes(self):
        return [s for s in self.server.seen if s[0] == "PUT"]

    def test_writes_ready_with_its_own_tokens(self):
        checker.round_once(self.azure, self.state, T0)
        self.assertEqual(self.config["data"]["azureReleases"]["apps"]["web"]["state"], "ready")
        self.assertEqual(self.config["metadata"]["resourceVersion"], "7")
        for method, path, _, auth in self.server.seen:
            if not path.endswith("/token"):
                self.assertEqual(auth, "Bearer kube" if path == checker.STATE_PATH else "Bearer arm")
        self.assertNotIn(SUB, json.dumps(self.config))

    def test_reads_every_page(self):
        self.pages = [{"value": [app()], "nextLink": f"{self.base}/x?page=2"}, {"value": [app(name="other")]}]
        self.assertEqual(set(checker.round_once(self.azure, self.state, T0)["apps"]), {"web", "other"})

    def test_no_write_when_a_read_fails(self):
        for code, pages in ((403, [{}]), (500, [{}]), (200, [{"error": "x"}]), (200, [{"value": [{}]}]),
                            (200, [{"value": [app(ready="web--2")], "nextLink": "https://elsewhere.invalid/"}])):
            self.arm_code, self.pages = code, pages
            with self.assertRaises((checker.ReadError, urllib.error.HTTPError)):
                checker.round_once(self.azure, self.state, T0)
        self.assertEqual(self.writes(), [])

    def test_log_line_has_no_id(self):
        self.arm_code, self.pages = 403, [{"error": f"/subscriptions/{SUB}"}]
        out, real = io.StringIO(), checker.time.sleep
        checker.time.sleep = lambda _: (_ for _ in ()).throw(KeyboardInterrupt)
        try:
            with unittest.mock.patch.dict(os.environ, self.env), contextlib.redirect_stdout(out), \
                    self.assertRaises(KeyboardInterrupt):
                checker.main()
        finally:
            checker.time.sleep = real
        self.assertIn("nothing written: HTTP 403", out.getvalue())
        self.assertNotIn(SUB, out.getvalue())


if __name__ == "__main__":
    unittest.main()
