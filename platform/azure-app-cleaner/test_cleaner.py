"""Offline tests: when an app is deleted, and every way it must not be."""
import contextlib
import copy
import datetime as dt
import http.server
import json
import os
import pathlib
import sys
import tempfile
import threading
import unittest
import urllib.error

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "azure-release-checker"))
import checker  # noqa: E402
import cleaner  # noqa: E402

T0 = dt.datetime(2026, 12, 25, 22, 20, 0, tzinfo=dt.timezone.utc)
SUB = "00000000-0000-0000-0000-000000000000"
BLOCKED = "observe failed: 400 (400 Bad Request) with error: ResourceNotProvisioned: not provisioned successfully"


def at(seconds):
    return T0 + dt.timedelta(seconds=seconds)


def app(state="Failed", ready=None, name="web", release="r1", **tags):
    return {"name": name, "systemData": {"lastModifiedAt": "2026-12-25T22:19:00Z"},
            "tags": {"Project": "idp-platform", "ManagedBy": "crossplane", "Team": "team-ops", "Release": release, **tags},
            "properties": {"provisioningState": state, "latestReadyRevisionName": ready}}


def thing(name="web", release="r1", message=BLOCKED, synced="False", namespace="team-ops", policies=None, **meta):
    notes = {cleaner.EXTERNAL_NAME: name, cleaner.RELEASE: release, **meta.pop("annotations", {})}
    return {"metadata": {"namespace": namespace, "annotations": notes, **meta},
            "spec": {"managementPolicies": policies} if policies else {},
            "status": {"conditions": [{"type": "Ready", "status": "True"}, {"type": "Synced", "status": synced, "message": message}]}}


def walk(steps, old=None):
    """Feeds rounds of (seconds, apps, objects), and counts a try as main does."""
    seen = []
    for seconds, apps, objects in steps:
        old, due = cleaner.plan(apps, objects, old, at(seconds))
        for name in due:
            old["apps"][name] = {"release": old["apps"][name]["release"], "tries": old["apps"][name]["tries"] + 1, "state": "waiting"}
        seen.append(due)
    return seen, old


def every(start, end, apps, objects, step=30):
    return [(s, apps, objects) for s in range(start, end + 1, step)]


class Plan(unittest.TestCase):
    def due(self, apps, objects):
        """Whether anything is due after an hour of the same answers."""
        return any(walk(every(0, 3600, apps, objects))[0])

    def test_a_failed_first_create_is_due_after_two_minutes(self):
        seen, _ = walk(every(0, 120, [app()], [thing()]))
        self.assertEqual(seen, [[], [], [], [], ["web"]])

    def test_an_app_that_served_or_still_runs_is_never_due(self):
        for item in (app(ready="web--1"), app(state="Succeeded"), app(state="InProgress"), app(state="Deleting"),
                     app(state="Canceled"), app(state=None), {**app(), "properties": None}):
            self.assertFalse(self.due([item], [thing()]), item)

    def test_an_answer_without_the_ready_revision_is_no_evidence(self):
        item = app()
        del item["properties"]["latestReadyRevisionName"]
        self.assertFalse(self.due([item], [thing()]))
        self.assertEqual(cleaner.plan([item], [thing()], None, T0)[0]["unclear"], ["web"])

    def test_an_app_that_is_not_ours_is_never_due(self):
        for tags in ({"Project": "x"}, {"ManagedBy": "someone"}, {"Team": "team-demo"}):
            self.assertFalse(self.due([app(**tags)], [thing()]), tags)
        self.assertFalse(self.due([{**app(), "tags": None}], [thing()]))

    def test_the_cluster_object_has_to_be_the_one_that_is_blocked(self):
        for objects in ([], [thing(name="other")], [thing(), thing()], [thing(synced="True")], [thing(message="cannot reach Azure")],
                        [thing(namespace="team-demo")], [thing(annotations={"crossplane.io/paused": "true"})], [thing(release="")],
                        [thing(policies=["Observe"])], [{**thing(), "status": {}}], [thing(), thing(namespace="team-demo")]):
            self.assertFalse(self.due([app()], objects), objects)

    def test_the_latched_release_is_still_cleared(self):
        # The Composition drops Update from a release that expired.
        self.assertTrue(self.due([app()], [thing(policies=["Observe", "Create", "Delete", "LateInitialize"])]))

    def test_three_tries_with_longer_waits_and_then_it_stops(self):
        steps, start, lengths = [], 0, (120, 300, 900)
        for length in lengths:
            steps += every(start, start + length, [app()], [thing()])
            # Gone, then created again, then failed again.
            steps += [(start + length + 30, [], [thing()]), (start + length + 60, [app(state="InProgress")], [thing()])]
            start += length + 90
        seen, old = walk(steps)
        self.assertEqual(sum(map(len, seen)), 3)
        self.assertEqual([i for i, d in enumerate(seen) if d], [4, 4 + 3 + 10, 4 + 3 + 10 + 3 + 30])
        seen, old = walk(every(start, start + 7200, [app()], [thing()]), old)
        self.assertEqual(sum(map(len, seen)), 0)
        self.assertEqual((old["apps"]["web"]["state"], old["apps"]["web"]["tries"]), ("gave-up", 3))
        # Another digest gets its own tries.
        again = every(start + 7230, start + 7350, [app()], [thing(release="r2")])
        self.assertEqual(walk(again, old)[0][-1], ["web"])
        # And a claim that is removed is cleared, however often it was tried.
        leaving = every(start + 7230, start + 7350, [app()], [thing(deletionTimestamp="2026-12-25T23:02:24Z")])
        self.assertEqual(walk(leaving, old)[0][0], ["web"])

    def test_tries_are_forgotten_once_it_is_ready_or_its_object_is_gone(self):
        old = {"observedAt": checker.stamp(T0), "apps": {"web": {"release": "r1", "tries": 2, "state": "waiting"}}}
        self.assertEqual(cleaner.plan([app(state="Succeeded")], [thing(synced="True")], old, at(30))[0]["apps"]["web"]["tries"], 2)
        self.assertEqual(cleaner.plan([app(state="Succeeded", ready="web--1")], [thing(synced="True")], old, at(30))[0]["apps"], {})
        self.assertEqual(cleaner.plan([app()], [], old, at(30))[0]["apps"], {})

    def test_no_time_is_counted_while_it_was_not_stuck_or_nobody_looked(self):
        stuck, fine = ([app()], [thing()]), ([app(state="InProgress")], [thing()])
        self.assertEqual(walk([(0, *stuck), (90, *stuck), (100, *fine), (130, *stuck)])[0][-1], [])
        self.assertEqual(walk([(0, *stuck), (3600, *stuck)])[0][-1], [])
        self.assertEqual(walk([(3600, *stuck), (0, *stuck)])[0][-1], [])

    def test_a_damaged_state_counts_as_empty(self):
        good = walk([(0, [app()], [thing()])])[1]
        for old in ("x", None, {**good, "observedAt": 7}, {**good, "apps": ["x"]}, {**good, "apps": {"web": "x"}},
                    {**good, "apps": {"web": {"release": "r1", "tries": "9", "stuckSince": "garbage"}}},
                    {**good, "apps": {"web": {"release": "r1", "tries": -5, "stuckSince": None}}}):
            state, due = cleaner.plan([app()], [thing()], old, at(30))
            self.assertEqual((due, state["apps"]["web"]["tries"], state["apps"]["web"]["stuckSince"]), ([], 0, checker.stamp(at(30))), old)


class Fake(http.server.BaseHTTPRequestHandler):
    def do(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        self.server.seen.append((self.command, self.path, body, self.headers.get("Authorization")))
        code, answer = self.server.answer(self.command, self.path, body)
        self.send_response(code)
        if code == 302:
            self.send_header("Location", answer)
        self.end_headers()
        if answer is not None:
            self.wfile.write(json.dumps(answer).encode())
    do_GET = do_POST = do_PUT = do_DELETE = do

    def log_message(self, *args):
        pass


class Round(unittest.TestCase):
    def setUp(self):
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        base = f"http://127.0.0.1:{self.server.server_port}"
        self.base, self.server.seen, self.server.answer = base, [], self.answer
        self.apps, self.now_app, self.objects = [app()], None, {"items": [thing()]}
        self.delete_code, self.put_code = 202, 200
        stuck = {"release": "r1", "tries": 0, "stuckSince": checker.stamp(at(-300)), "state": "stuck"}
        self.config = {"metadata": {"resourceVersion": "7"}, "data": {"azureCleanups": {"observedAt": checker.stamp(at(-30)), "apps": {"web": stuck}}}}
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.dir = tempfile.TemporaryDirectory()
        for name, text in (("token", "kube"), ("azure", "assertion")):
            pathlib.Path(self.dir.name, name).write_text(text, encoding="utf-8")
        env = {"AZURE_TENANT_ID": "tenant", "AZURE_CLIENT_ID": "client", "AZURE_SUBSCRIPTION_ID": SUB, "AZURE_RESOURCE_GROUP": "apps",
               "AZURE_FEDERATED_TOKEN_FILE": os.path.join(self.dir.name, "azure"), "AZURE_LOGIN_URL": base, "AZURE_ARM_URL": base,
               "KUBERNETES_API_URL": base, "SERVICE_ACCOUNT_DIR": self.dir.name}
        self.azure, self.state = cleaner.Azure(env), cleaner.State(env)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.dir.cleanup()

    def answer(self, method, path, body):
        if path.endswith("/token"):
            return 200, {"access_token": "arm", "expires_in": 3600}
        if path == cleaner.STATE_PATH:
            if method == "PUT":
                if self.put_code != 200:
                    return self.put_code, {}
                sent = json.loads(body)
                if sent["metadata"]["resourceVersion"] != self.config["metadata"]["resourceVersion"]:
                    return 409, {}
                sent["metadata"]["resourceVersion"] += "1"
                self.config = sent
            return 200, self.config
        if path == cleaner.OBJECTS_PATH:
            return 200, self.objects
        if method == "DELETE":
            return self.delete_code, self.base + "/stolen" if self.delete_code == 302 else None
        if "/containerApps/" in path:
            return 200, self.now_app or self.apps[0]
        return 200, {"value": self.apps}

    def round(self):
        return cleaner.round_once(self.azure, self.state, T0)

    def deletes(self):
        return [p for m, p, *_ in self.server.seen if m == "DELETE"]

    def entry(self):
        return self.config["data"]["azureCleanups"]["apps"]["web"]

    def test_deletes_that_one_app_and_counts_it_first(self):
        self.assertEqual(self.round()[1], "web")
        self.assertEqual(self.deletes(), [f"/subscriptions/{SUB}/resourceGroups/apps/providers/Microsoft.App/containerApps/web?api-version={checker.API_VERSION}"])
        self.assertEqual((self.entry()["tries"], "stuckSince" in self.entry()), (1, False))
        order = [m for m, p, *_ in self.server.seen if m in ("PUT", "DELETE")]
        self.assertEqual(order, ["PUT", "DELETE"])
        for method, path, _, auth in self.server.seen:
            if not path.endswith("/token"):
                self.assertEqual(auth, "Bearer kube" if path.startswith("/apis/") else "Bearer arm")
        self.assertNotIn(SUB, json.dumps(self.config))

    def test_a_change_since_the_list_stops_it_and_is_no_try(self):
        base = app()
        for change in ({"properties": {"provisioningState": "Succeeded", "latestReadyRevisionName": "web--1"}}, {"tags": {**base["tags"], "Release": "r2"}},
                       {"systemData": {"lastModifiedAt": "2026-12-25T22:19:59Z"}}, {"name": "other"}):
            before = copy.deepcopy(self.config)
            self.now_app = {**base, **change}
            self.assertEqual(self.round()[1], None, change)
            self.assertEqual((self.entry()["tries"], self.entry()["stuckSince"]), (0, checker.stamp(T0)))
            self.config = before
        self.assertEqual(self.deletes(), [])

    def test_no_delete_without_a_saved_count(self):
        for code in (403, 409, 500):
            self.put_code = code
            with self.assertRaises(urllib.error.HTTPError):
                self.round()
        self.assertEqual(self.deletes(), [])

    def test_no_delete_on_half_an_object_list(self):
        for answer in ({"items": [thing()], "metadata": {"continue": "x"}}, {"error": "x"}):
            self.objects = answer
            with self.assertRaises(checker.ReadError):
                self.round()
        self.assertEqual(self.deletes(), [])

    def test_a_delete_azure_refused_is_no_try_and_one_without_a_clear_answer_is(self):
        before = copy.deepcopy(self.config)
        for code, tries in ((403, 0), (409, 0), (500, 1), (302, 1)):
            self.config, self.delete_code = copy.deepcopy(before), code
            with self.assertRaises(urllib.error.HTTPError):
                self.round()
            self.assertEqual(self.entry()["tries"], tries, code)
        self.assertNotIn("/stolen", [p for _, p, *_ in self.server.seen])

    def test_one_delete_a_round(self):
        self.apps = [app(), app(name="two")]
        self.now_app = app()
        self.objects = {"items": [thing(), thing(name="two")]}
        apps = self.config["data"]["azureCleanups"]["apps"]
        apps["two"] = dict(apps["web"])
        self.round()
        self.assertEqual(len(self.deletes()), 1)

    def test_nothing_due_writes_the_state_and_deletes_nothing(self):
        with contextlib.suppress(KeyError):
            del self.config["data"]["azureCleanups"]
        self.assertEqual(self.round()[1], None)
        self.assertEqual((self.deletes(), self.entry()["state"]), ([], "stuck"))
        # The same answer half a minute later is not written again, a minute later it is.
        for seconds, writes in ((30, 1), (60, 2)):
            cleaner.round_once(self.azure, self.state, at(seconds))
            self.assertEqual(len([1 for m, *_ in self.server.seen if m == "PUT"]), writes)


if __name__ == "__main__":
    unittest.main()
