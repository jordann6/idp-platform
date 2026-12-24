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
        self.assertEqual(self.states([(0, app()), (290, app()), (580, app()), (599, app()), (600, app()), (880, app())]),
                         ["pending"] * 4 + ["not-ready"] * 2)

    def test_late_revision_still_becomes_ready(self):
        self.assertEqual(self.states([(0, app()), (290, app()), (580, app()), (700, app()), (715, app(ready="web--2"))])[-2:],
                         ["not-ready", "ready"])

    def test_next_release_gets_its_own_time(self):
        self.assertEqual(self.states([(0, app()), (290, app()), (580, app()), (700, app()), (715, app(release="next"))]),
                         ["pending"] * 3 + ["not-ready", "pending"])

    def test_next_revision_of_the_release_gets_its_own_time(self):
        self.assertEqual(self.states([(0, app()), (300, app()), (599, app(latest="web--3")), (601, app(latest="web--3"))]),
                         ["pending"] * 4)

    def test_no_time_is_counted_across_an_outage(self):
        # Gaps under 5 minutes count, a gap in which the result expired does not.
        self.assertEqual(self.states([(0, app()), (290, app()), (580, app()), (610, app())])[-1], "not-ready")
        self.assertEqual(self.states([(0, app()), (3600, app()), (3900, app())]), ["pending"] * 3)

    def test_failed_update_is_not_a_slow_one(self):
        for end in ("Failed", "Canceled"):
            entry = checker.judge(app(ready="web--2", state=end), None, T0)
            self.assertEqual((entry["state"], entry["provisioningState"]), ("failed", end))

    def test_damaged_result_counts_as_absent(self):
        good = checker.build([app()], {}, T0)
        entry = {**good["apps"]["web"], "notReadySince": "garbage"}
        for old in ({**good, "apps": {"web": entry}}, {**good, "expiresAt": 7}, {**good, "apps": ["x"]},
                    {**good, "apps": {"web": "x"}}, "x", None):
            self.assertEqual(checker.build([app()], old, at(5))["apps"]["web"]["notReadySince"], checker.stamp(at(5)))
            self.assertTrue(checker.should_write(old, checker.build([app()], old, at(5)), at(5)))

    def test_clock_set_back(self):
        old = checker.build([app()], {}, at(3600))
        new = checker.build([app()], old, T0)
        self.assertEqual(new["apps"]["web"]["notReadySince"], checker.stamp(T0))
        ready = checker.build([app(ready="web--2")], {}, at(3600))
        self.assertTrue(checker.should_write(ready, checker.build([app(ready="web--2")], ready, T0), T0))
        far = {**checker.build([app(ready="web--2")], {}, T0), "expiresAt": "2099-01-01T00:00:00Z"}
        self.assertTrue(checker.should_write(far, checker.build([app(ready="web--2")], far, at(5)), at(5)))

    def test_missing_fields_are_never_ready(self):
        for change in ({"release": ""}, {"latest": "", "ready": ""}, {"state": None}, {"state": "InProgress"}):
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
        if code == 302:
            self.send_header("Location", answer)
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
        self.login_code = 200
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
            return self.login_code, self.base + "/stolen" if self.login_code == 302 else {"access_token": "arm", "expires_in": 3600}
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

    def test_redirects_are_not_followed(self):
        for login, arm in ((302, 200), (200, 302)):
            self.login_code, self.arm_code, self.pages = login, arm, [self.base + "/stolen"]
            self.azure.token_until = 0.0
            with self.assertRaises(urllib.error.HTTPError):
                checker.round_once(self.azure, self.state, T0)
        self.assertEqual([s for s in self.server.seen if s[1] == "/stolen"], [])
        self.assertEqual(self.writes(), [])

    def test_refused_token_is_not_used_again(self):
        for code, logins in ((500, 1), (401, 1), (200, 2)):
            self.arm_code = code
            with contextlib.suppress(urllib.error.HTTPError):
                checker.round_once(self.azure, self.state, T0)
            self.assertEqual(len([s for s in self.server.seen if s[1].endswith("/token")]), logins, code)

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
