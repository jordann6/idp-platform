"""Offline tests: the live rollouts of 2026-12-23, AWS's published signing
vectors, and every way a read can fail."""
import contextlib
import datetime as dt
import http.server
import io
import json
import os
import re
import tempfile
import threading
import unittest
import unittest.mock
import urllib.error
import urllib.parse

import checker

T0 = dt.datetime(2026, 12, 23, 21, 49, 46, tzinfo=dt.timezone.utc)
# Put together here so that no ARN with an account ID stands in the file.
ACCOUNT = "0123456789" + "01"
ARN = f"arn:aws:ecs:us-east-1:{ACCOUNT}"
DEPLOYMENT = "0303059" + "0" * 12


def at(seconds):
    return T0 + dt.timedelta(seconds=seconds)


def deploy(revision, rollout, status="PRIMARY", reason="", created=0, desired=1, running=1, failed=0):
    return {"id": f"ecs-svc/{DEPLOYMENT}", "status": status, "rolloutState": rollout, "rolloutStateReason": reason,
            "taskDefinition": f"{ARN}:task-definition/idp-team-demo-web:{revision}", "createdAt": at(created).timestamp(),
            "desiredCount": desired, "runningCount": running, "pendingCount": 0, "failedTasks": failed}


def service(*deployments, name="idp-web", status="ACTIVE"):
    return {"serviceName": name, "serviceArn": f"{ARN}:service/c/{name}", "status": status, "deployments": list(deployments),
            "events": [{"message": f"(service {name}) {ARN}"}]}


GAVE_UP = "ECS deployment circuit breaker: tasks failed to start."
GOING_BACK = f"ECS deployment circuit breaker: rolling back to deploymentId ecs-svc/{DEPLOYMENT}."


class Judge(unittest.TestCase):
    def run_steps(self, *steps):
        old, seen = {}, []
        for seconds, *deployments in steps:
            old = checker.build([service(*deployments)], old, at(seconds))
            seen.append(old["services"]["idp-web"])
        return seen

    def test_live_rollback(self):
        # 21:49:33Z to 21:56:56Z on 2026-12-23, as DescribeServices returned it.
        old = deploy(7, "COMPLETED", "ACTIVE", created=-600)
        seen = self.run_steps(
            (-13, deploy(7, "COMPLETED", created=-600)),
            (0, deploy(8, "IN_PROGRESS", running=0), old),
            (123, deploy(8, "IN_PROGRESS", running=0, failed=1), old),
            (390, deploy(7, "IN_PROGRESS", reason=GOING_BACK, created=-600), deploy(8, "FAILED", "ACTIVE", GAVE_UP, failed=3)),
            (396, deploy(7, "IN_PROGRESS", reason=GOING_BACK, created=-600), deploy(8, "FAILED", "DRAINING", GAVE_UP, failed=3)),
            (430, deploy(7, "COMPLETED", created=-600)),
            (4000, deploy(7, "COMPLETED", created=-600)),
        )
        self.assertEqual([(s["taskDefinition"][-1], s["state"]) for s in seen],
                         [("7", "ready"), ("8", "pending"), ("8", "pending"), ("7", "pending"), ("7", "pending"), ("7", "ready"), ("7", "ready")])
        self.assertNotIn("lastFailure", seen[2])
        for entry in seen[3:]:
            self.assertEqual(entry["lastFailure"], {"taskDefinition": "idp-team-demo-web:8", "reason": GAVE_UP})

    def test_running_is_not_ready(self):
        # 22:12:36Z to 22:15:10Z on 2026-12-23: the task ran for two minutes first.
        seen = self.run_steps((0, deploy(9, "IN_PROGRESS", running=0)), (44, deploy(9, "IN_PROGRESS")), (154, deploy(9, "COMPLETED")))
        self.assertEqual([s["state"] for s in seen], ["pending", "pending", "ready"])

    def test_first_release_that_fails_stays_primary(self):
        entry = self.run_steps((600, deploy(1, "FAILED", reason=GAVE_UP, running=0, failed=3)))[0]
        self.assertEqual((entry["state"], entry["reason"], entry["failedTasks"]), ("failed", GAVE_UP, 3))
        self.assertNotIn("lastFailure", entry)

    def test_time_runs_from_the_deployment(self):
        seen = self.run_steps((1199, deploy(1, "IN_PROGRESS")), (1200, deploy(1, "IN_PROGRESS")),
                              (1300, deploy(2, "IN_PROGRESS", created=1290)), (1310, deploy(2, "COMPLETED", created=1290)))
        self.assertEqual([s["state"] for s in seen], ["pending", "not-ready", "pending", "ready"])
        # A slow one that completes after all is ready, and an outage does not restart the time.
        self.assertEqual([s["state"] for s in self.run_steps((0, deploy(1, "IN_PROGRESS")), (9000, deploy(1, "IN_PROGRESS")),
                                                             (9015, deploy(1, "COMPLETED")))], ["pending", "not-ready", "ready"])

    def test_failure_ends_when_ecs_deploys_it_again(self):
        failed = deploy(8, "FAILED", "ACTIVE", GAVE_UP)
        seen = self.run_steps((0, deploy(7, "COMPLETED"), failed), (15, deploy(8, "IN_PROGRESS", created=10)), (30, deploy(8, "COMPLETED")),
                              (45, deploy(9, "COMPLETED")))
        self.assertEqual(["lastFailure" in s for s in seen], [True, False, False, False])

    def test_newest_failure_is_kept(self):
        entry = self.run_steps((0, deploy(7, "COMPLETED"), deploy(9, "FAILED", "ACTIVE", created=50), deploy(8, "FAILED", "DRAINING", created=5)))[0]
        self.assertEqual(entry["lastFailure"]["taskDefinition"], "idp-team-demo-web:9")

    def test_failure_is_kept_across_an_outage(self):
        old = checker.build([service(deploy(7, "COMPLETED"), deploy(8, "FAILED", "ACTIVE", GAVE_UP))], {}, T0)
        self.assertIn("lastFailure", checker.build([service(deploy(7, "COMPLETED"))], old, at(9000))["services"]["idp-web"])

    def test_missing_fields_are_never_ready(self):
        good = deploy(1, "COMPLETED")
        for change in ({"rolloutState": None}, {"rolloutState": "SUCCESSFUL"}, {"taskDefinition": None}, {"taskDefinition": f"{ARN}:task-definition/x"},
                       {"status": "ACTIVE"}, {"desiredCount": 0}, {"desiredCount": None}, {"desiredCount": True}):
            self.assertEqual(checker.judge(service({**good, **change}), None, T0)["state"], "pending", change)
        for item in (service(good, status="DRAINING"), service(), {"serviceName": "x"}, {"deployments": ["x"], "status": "ACTIVE"}):
            self.assertEqual(checker.judge(item, None, T0)["state"], "pending", item)
        for created in (None, "x", True, at(9000).timestamp()):
            self.assertEqual(checker.judge(service({**deploy(1, "IN_PROGRESS"), "createdAt": created}), None, at(5))["state"], "pending", created)

    def test_damaged_result_counts_as_absent(self):
        now = [service(deploy(7, "COMPLETED"))]
        good = checker.build(now, {}, T0)
        entry = good["services"]["idp-web"]
        for services in ("x", ["x"], {"idp-web": "x"}, {"idp-web": {**entry, "lastFailure": "x"}}, {"idp-web": {**entry, "lastFailure": {"taskDefinition": 7}}}):
            old = {**good, "services": services}
            new = checker.build(now, old, at(5))
            self.assertEqual(new["services"], good["services"], services)
            self.assertTrue(checker.should_write(old, new, at(5)))
        for old in ({**good, "expiresAt": 7}, {**good, "observedAt": "garbage"}, "x", None):
            self.assertTrue(checker.should_write(old, checker.build(now, old, at(5)), at(5)))

    def test_write_on_change_refresh_and_clock_set_back(self):
        def item(rollout, old, seconds):
            return checker.build([service(deploy(1, rollout))], old, at(seconds))
        old = item("IN_PROGRESS", {}, 0)
        self.assertFalse(checker.should_write(old, item("IN_PROGRESS", old, 15), at(15)))
        self.assertTrue(checker.should_write(old, item("IN_PROGRESS", old, 60), at(60)))
        self.assertTrue(checker.should_write(old, item("COMPLETED", old, 15), at(15)))
        later = item("COMPLETED", {}, 3600)
        self.assertTrue(checker.should_write(later, item("COMPLETED", later, 0), T0))
        far = {**item("COMPLETED", {}, 0), "expiresAt": "2099-01-01T00:00:00Z"}
        self.assertTrue(checker.should_write(far, item("COMPLETED", far, 5), at(5)))

    def test_reasons_are_cleaned(self):
        text = checker.clean(f"role {ARN}:role/x, target 10.0.1.7 (port 8080) in {ACCOUNT}, {GOING_BACK}\n\u2026" + "z" * 400)
        self.assertEqual(text[:112], "role <arn>, target <address> (port 8080) in <id>, ECS deployment circuit breaker: rolling back to deploymentId e")
        self.assertLessEqual(len(text), 200)
        self.assertEqual(checker.clean(None), "")


class Signature(unittest.TestCase):
    """AWS's Signature Version 4 test suite, the header variants of the requests
    this checker could make: github.com/awslabs/aws-c-auth, commit
    3281f8692e6fd10562c4585a4dded5c16b322698, tests/aws-signing-test-suite/v4.
    The key pair is the suite's own example."""

    HOST = {"Host": "example.amazonaws.com", "X-Amz-Date": "20150830T123600Z"}
    # The suite's published example, not a credential.
    TOKEN = "6e86291e8372ff2a2260956d9b8aae1d763fbf315fa00fa31553b73ebf194267"  # gitleaks:allow
    FORM = {"Content-Type": "application/x-www-form-urlencoded", "Content-Length": "13",
            "X-Amz-Content-Sha256": "9095672bbd1f56dfc5b65f3e153adc8731a4a654192329106275f4c7b24d0b6e"}
    VECTORS = [
        ("get-vanilla", "GET", {}, b"", "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"),
        ("post-vanilla", "POST", {}, b"", "5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b"),
        ("get-vanilla-with-session-token", "GET", {"X-Amz-Security-Token": TOKEN}, b"",
         "07ec1639c89043aa0e3e2de82b96708f198cceab042d4a97044c66dd9f74e7f8"),
        ("post-header-key-sort", "POST", {"My-Header1": "value1"}, b"", "c5410059b04c1ee005303aed430f6e6645f61f4dc9e1461ec8f8916fdf18852c"),
        ("post-header-value-case", "POST", {"My-Header1": "VALUE1"}, b"", "cdbc9802e29d2942e5e10b5bccfdd67c5f22c7c4e8ae67b53629efa58b974b7d"),
        ("get-header-value-trim", "GET", {"My-Header1": " value1", "My-Header2": ' "a   b   c"'}, b"",
         "acc3ed3afb60bb290fc8d2dd0098b9911fcaa05412b367055dee359757a9c736"),
        ("post-x-www-form-urlencoded", "POST", FORM, b"Param1=value1", "d3875051da38690788ef43de4db0d8f280229d82040bfac253562e56c3f20e0b"),
    ]

    def test_published_vectors(self):
        when = dt.datetime(2015, 8, 30, 12, 36, tzinfo=dt.timezone.utc)
        for name, method, extra, body, expected in self.VECTORS:
            header = checker.sign(method, {**self.HOST, **extra}, body, "us-east-1", "service", "AKIDEXAMPLE",
                                  "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", when)
            names = ";".join(sorted(n.lower() for n in {**self.HOST, **extra}))
            self.assertEqual(header, "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, "
                                     f"SignedHeaders={names}, Signature={expected}", name)


class Fake(http.server.BaseHTTPRequestHandler):
    def do(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        self.server.seen.append((self.command, self.path, body, dict(self.headers)))
        code, answer = self.server.answer(self.command, self.path, body, self.headers)
        self.send_response(code)
        if code == 302:
            self.send_header("Location", answer)
        self.end_headers()
        self.wfile.write(answer.encode() if isinstance(answer, str) else json.dumps(answer).encode())
    do_GET = do_POST = do_PUT = do

    def log_message(self, *args):
        pass


class Round(unittest.TestCase):
    def setUp(self):
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.server.seen, self.sts_code, self.ecs_code, self.refusal = [], 200, 200, {}
        self.running = {"idp-web": service(deploy(2, "COMPLETED"))}
        self.listed, self.page_size, self.extra, self.failures = None, 100, {}, []
        self.config = {"metadata": {"resourceVersion": "7"}, "data": {}}
        self.server.answer = self.answer
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.dir = tempfile.TemporaryDirectory()
        for name, text in (("token", "kube"), ("aws", "projected")):
            with open(os.path.join(self.dir.name, name), "w", encoding="utf-8") as handle:
                handle.write(text)
        self.env = {"AWS_ROLE_ARN": f"arn:aws:iam::{ACCOUNT}:role/r", "AWS_REGION": "us-east-1", "ECS_CLUSTER": "c",
                    "AWS_WEB_IDENTITY_TOKEN_FILE": os.path.join(self.dir.name, "aws"),
                    "AWS_STS_URL": self.base + "/sts", "AWS_ECS_URL": self.base,
                    "KUBERNETES_API_URL": self.base, "SERVICE_ACCOUNT_DIR": self.dir.name}
        self.aws, self.state = checker.Aws(self.env), checker.State(self.env)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.dir.cleanup()

    def answer(self, method, path, body, headers):
        if path == "/stolen":
            return 200, {}
        if path == "/sts/":
            keys = "<AccessKeyId>key</AccessKeyId><SecretAccessKey>secret</SecretAccessKey><SessionToken>session</SessionToken>"
            return self.sts_code, self.base + "/stolen" if self.sts_code == 302 else (
                '<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleWithWebIdentityResult>'
                f"<Credentials>{keys}</Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>")
        if path == checker.STATE_PATH:
            if method == "PUT":
                self.config = json.loads(body)
            return 200, self.config
        if self.ecs_code != 200:
            return self.ecs_code, self.base + "/stolen" if self.ecs_code == 302 else self.refusal
        question = json.loads(body)
        if headers["X-Amz-Target"].endswith(".ListServices"):
            names = sorted(self.running) if self.listed is None else self.listed
            start = int(question.get("nextToken") or 0)
            more = {"nextToken": str(start + self.page_size)} if len(names) > start + self.page_size else {}
            return 200, {"serviceArns": [f"{ARN}:service/c/{n}" for n in names[start:start + self.page_size]], **more, **self.extra}
        return 200, {"services": [self.running[n] for n in question["services"] if n in self.running], "failures": self.failures}

    def round(self):
        return checker.round_once(self.aws, self.state, T0)

    def seen(self, method="POST", path="/"):
        return [s for s in self.server.seen if s[:2] == (method, path)]

    def test_writes_ready_and_no_id(self):
        self.running["idp-web"]["deployments"].append(deploy(3, "FAILED", "ACTIVE", GOING_BACK))
        self.round()
        entry = self.config["data"]["awsReleases"]["services"]["idp-web"]
        self.assertEqual((entry["state"], entry["taskDefinition"]), ("ready", "idp-team-demo-web:2"))
        self.assertEqual(self.config["metadata"]["resourceVersion"], "7")
        self.assertNotRegex(json.dumps(self.config["data"]), r"arn:|[0-9]{12}")

    def test_each_caller_gets_its_own_credential(self):
        self.round()
        form = urllib.parse.parse_qs(self.seen(path="/sts/")[0][2])
        self.assertEqual((form["Action"], form["WebIdentityToken"], form["RoleArn"]),
                         (["AssumeRoleWithWebIdentity"], ["projected"], [self.env["AWS_ROLE_ARN"]]))
        for _, _, body, headers in self.seen():
            when = dt.datetime.strptime(headers["X-Amz-Date"], "%Y%m%dT%H%M%SZ").replace(tzinfo=dt.timezone.utc)
            signed = {n: headers[n] for n in ("Host", "Content-Type", "X-Amz-Date", "X-Amz-Security-Token", "X-Amz-Target")}
            self.assertEqual(headers["X-Amz-Security-Token"], "session")
            self.assertEqual(headers["Host"], self.base.removeprefix("http://"))
            self.assertEqual(headers["Authorization"], checker.sign("POST", signed, body.encode(), "us-east-1", "ecs", "key", "secret", when))
        for call in self.server.seen:
            if call[1] == checker.STATE_PATH:
                self.assertEqual(call[3]["Authorization"], "Bearer kube")

    def test_reads_every_page_and_batch(self):
        self.running = {f"idp-{i:02}": service(deploy(1, "COMPLETED"), name=f"idp-{i:02}") for i in range(23)}
        self.running["other"] = service(deploy(1, "COMPLETED"), name="other")
        self.page_size = 9
        self.assertEqual(set(self.round()["services"]), set(self.running) - {"other"})
        asked = [json.loads(s[2]).get("services") for s in self.seen()]
        self.assertEqual([len(a) for a in asked if a], [10, 10, 3])

    def test_no_service_is_a_reading(self):
        self.running = {}
        self.assertEqual(self.round()["services"], {})
        self.assertEqual(len(self.seen("PUT", checker.STATE_PATH)), 1)

    def test_a_service_deleted_since_it_was_listed(self):
        self.listed, self.failures = ["idp-gone", "idp-web"], [{"arn": f"{ARN}:service/c/idp-gone", "reason": "MISSING"}]
        self.assertEqual(set(self.round()["services"]), {"idp-web"})

    def test_no_write_when_a_read_fails(self):
        def reset(**kw):
            self.ecs_code, self.listed, self.failures, self.extra = 200, None, [], {}
            for key, value in kw.items():
                setattr(self, key, value)
        for broken in ({"ecs_code": 400}, {"ecs_code": 500}, {"extra": {"serviceArns": "x"}}, {"extra": {"nextToken": "0"}},
                       {"listed": ["idp-gone", "idp-web"]}, {"failures": [{"reason": "ACCESS"}]}):
            reset(**broken)
            with self.assertRaises((checker.ReadError, urllib.error.HTTPError), msg=broken):
                self.round()
        self.assertEqual(self.seen("PUT", checker.STATE_PATH), [])
        reset()
        self.round()
        self.assertEqual(len(self.seen("PUT", checker.STATE_PATH)), 1)

    def test_redirects_are_not_followed(self):
        for sts, ecs in ((302, 200), (200, 302)):
            self.sts_code, self.ecs_code, self.aws.keys_until = sts, ecs, 0.0
            with self.assertRaises(urllib.error.HTTPError):
                self.round()
        self.assertEqual([s for s in self.server.seen if s[1] == "/stolen"], [])
        self.assertEqual(self.seen("PUT", checker.STATE_PATH), [])

    def test_refused_token_is_not_used_again(self):
        for code, logins in ((200, 1), (200, 1), (400, 1), (200, 2)):
            self.ecs_code = code
            with contextlib.suppress(urllib.error.HTTPError):
                self.round()
            self.assertEqual(len(self.seen(path="/sts/")), logins)

    def test_log_line_has_no_id(self):
        def log():
            out = io.StringIO()
            stop = unittest.mock.patch.object(checker.time, "sleep", side_effect=KeyboardInterrupt)
            with unittest.mock.patch.dict(os.environ, self.env), contextlib.redirect_stdout(out), stop, self.assertRaises(KeyboardInterrupt):
                checker.main()
            return out.getvalue()
        self.assertRegex(log(), r"^\S+ ok idp-web=ready\n$")
        self.ecs_code, self.refusal = 400, {"__type": "AccessDeniedException", "message": f"User: arn:aws:sts::{ACCOUNT}:assumed-role/r is not"}
        self.assertTrue(re.fullmatch(r"\S+ read failed, nothing written: HTTP 400 AccessDeniedException\n", log()))
        self.refusal = {"__type": f"com.amazonaws#{ACCOUNT}"}
        self.assertTrue(log().endswith("HTTP 400\n"))
        self.sts_code = 403
        self.assertTrue(log().endswith("HTTP 403\n"))


if __name__ == "__main__":
    unittest.main()
