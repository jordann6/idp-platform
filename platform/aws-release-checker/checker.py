"""AWS release readiness checker (ADR-0022, AWS amendment of 2026-12-24).

Reads the platform's ECS services in one cluster and writes, for each one, what
ECS says about the rollout of its primary deployment. xwebservice-aws reads the
result from the EnvironmentConfig aws-release-state. The checker decides
nothing about a claim, holds no stored credential, and can change nothing in
AWS.

A round that fails anywhere writes nothing. The last result then passes its
expiresAt, and the Composition reports the release as unknown, never as ready.
ARNs and account IDs are dropped as soon as an answer is read. Logs carry an
error type, an HTTP status and AWS's error code only, because AWS puts the
caller's ARN in its error messages.

The parts that are not about AWS are copied from platform/azure-release-checker,
not shared. The ADR says why.
"""
import datetime as dt
import hashlib
import hmac
import json
import os
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree

POLL_SECONDS = 15
# contracts/README.md: a source older than 5 minutes is stale.
FRESH_SECONDS = 300
# Unchanged results are written again this often, to move expiresAt forward.
REFRESH_SECONDS = 60
# How long ECS may keep one deployment in progress before it is reported as not
# ready. It is the provider's own limit for its wait (ADR-0022, B3). The
# circuit breaker normally ends a bad deployment long before, in under 7
# minutes on 2026-12-23.
READY_TIMEOUT_SECONDS = 1200
# DescribeServices takes at most 10 names.
BATCH = 10
MAX_PAGES = 50
NAME_PREFIX = "idp-"
ECS_TARGET = "AmazonEC2ContainerServiceV20141113"
STATE_PATH = "/apis/apiextensions.crossplane.io/v1beta1/environmentconfigs/aws-release-state"
SERVICE_ACCOUNT = "/var/run/secrets/kubernetes.io/serviceaccount"


class ReadError(Exception):
    """A round that must not be written."""


def stamp(when):
    return when.strftime("%Y-%m-%dT%H:%M:%SZ")


def parse(text):
    """The time in a stored result, or None. A damaged one counts as absent."""
    try:
        return dt.datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc)
    except (TypeError, ValueError):
        return None


def mapping(value):
    return value if isinstance(value, dict) else {}


def count(value):
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def revision(arn):
    """family:revision from a task definition ARN, or empty."""
    found = re.search(r":task-definition/([A-Za-z0-9_-]{1,255}:[0-9]{1,10})\Z", arn if isinstance(arn, str) else "")
    return found.group(1) if found else ""


def clean(text):
    """ECS's own reason without ARNs, account IDs, deployment IDs or addresses."""
    text = re.sub(r"arn:aws[^\s,)\"']*", "<arn>", text if isinstance(text, str) else "")
    text = re.sub(r"\b[0-9]{1,3}(\.[0-9]{1,3}){3}\b", "<address>", text)
    text = re.sub(r"[0-9]{12,}", "<id>", text)
    return " ".join(re.sub(r"[^\x20-\x7e]", " ", text).split())[:200]


def judge(service, previous, now):
    """One service's entry: its primary deployment, and a failed one before it.

    ready       ECS completed the primary deployment
    failed      ECS gave up on the primary deployment, and had no completed
                deployment to go back to, or it would not be the primary
    pending     in progress
    not-ready   in progress for READY_TIMEOUT_SECONDS since ECS created it

    After a rollback the primary deployment is the earlier task definition's.
    ECS shows the failed one next to it only until its tasks are gone, under a
    minute on 2026-12-23, so it is kept in the entry until ECS makes that task
    definition the primary one again. A revision number is never used twice, so
    a kept failure can never be taken for another release's.

    The time runs from ECS's own createdAt, so it needs no memory: a new
    deployment has its own, and an outage of the checker does not change it.
    """
    deployments = [mapping(d) for d in service.get("deployments") or []]
    primary = next((d for d in deployments if d.get("status") == "PRIMARY"), {})
    task, rollout = revision(primary.get("taskDefinition")), primary.get("rolloutState")
    created = primary.get("createdAt")
    created = created if isinstance(created, (int, float)) and not isinstance(created, bool) else None
    desired = count(primary.get("desiredCount"))
    entry = {
        "taskDefinition": task,
        "rolloutState": rollout if rollout in ("COMPLETED", "FAILED", "IN_PROGRESS") else "",
        "reason": clean(primary.get("rolloutStateReason")),
        "desired": desired,
        "running": count(primary.get("runningCount")),
        "pending": count(primary.get("pendingCount")),
        "failedTasks": count(primary.get("failedTasks")),
    }
    lost = [d for d in deployments if d is not primary and d.get("rolloutState") == "FAILED" and revision(d.get("taskDefinition"))]
    if lost:
        last = max(lost, key=lambda d: d["createdAt"] if isinstance(d.get("createdAt"), (int, float)) else 0)
        failure = {"taskDefinition": revision(last["taskDefinition"]), "reason": clean(last.get("rolloutStateReason"))}
    else:
        kept = mapping(mapping(previous).get("lastFailure"))
        failure = {"taskDefinition": kept.get("taskDefinition"), "reason": clean(kept.get("reason"))}
    if isinstance(failure["taskDefinition"], str) and failure["taskDefinition"] not in ("", task):
        entry["lastFailure"] = failure
    # A service that wants no task completes a deployment without starting one,
    # and one that is being deleted is no release.
    if not task or desired < 1 or service.get("status") != "ACTIVE":
        return {**entry, "state": "pending"}
    if rollout == "COMPLETED":
        return {**entry, "state": "ready"}
    if rollout == "FAILED":
        return {**entry, "state": "failed"}
    late = rollout == "IN_PROGRESS" and created is not None and now.timestamp() - created >= READY_TIMEOUT_SECONDS
    return {**entry, "state": "not-ready" if late else "pending"}


def build(services, old, now):
    # Kept failures outlive a gap in the readings, because they stay true.
    before = mapping(mapping(old).get("services"))
    result = {}
    for service in services:
        name = mapping(service).get("serviceName")
        if not isinstance(name, str) or not name:
            raise ReadError("service without a name")
        result[name] = judge(service, before.get(name), now)
    return {
        "observedAt": stamp(now),
        "expiresAt": stamp(now + dt.timedelta(seconds=FRESH_SECONDS)),
        "services": result,
    }


def should_write(old, new, now):
    old = mapping(old)
    if old.get("services") != new["services"]:
        return True
    seen, until = parse(old.get("observedAt")), parse(old.get("expiresAt"))
    if not seen or not until:
        return True
    # Times ahead of what this clock would write mean it was set back.
    if seen > now or until > now + dt.timedelta(seconds=FRESH_SECONDS):
        return True
    return (now - seen).total_seconds() >= REFRESH_SECONDS


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """urllib would send the credentials on to the new address. A redirect fails."""

    def redirect_request(self, *args, **kwargs):
        return None


def call(url, data=None, headers=None, method=None, context=None, load=json.load):
    request = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=context))
    with opener.open(request, timeout=10) as response:
        return load(response)


def read_file(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read().strip()


def sign(method, headers, body, region, service, key, secret, now):
    """The Authorization header of Signature Version 4, for path / and no query.

    headers must hold every header to sign, host and x-amz-date included. The
    steps are AWS's own (IAM User Guide, Create a signed AWS API request), and
    the tests check them against AWS's published vectors.
    """
    signed = sorted((name.lower(), " ".join(value.split())) for name, value in headers.items())
    names = ";".join(name for name, _ in signed)
    canonical = "\n".join([method, "/", "", *(f"{n}:{v}" for n, v in signed), "", names, hashlib.sha256(body).hexdigest()])
    day = now.strftime("%Y%m%d")
    scope = f"{day}/{region}/{service}/aws4_request"
    text = "\n".join(["AWS4-HMAC-SHA256", now.strftime("%Y%m%dT%H%M%SZ"), scope, hashlib.sha256(canonical.encode()).hexdigest()])
    digest = ("AWS4" + secret).encode()
    for part in (day, region, service, "aws4_request"):
        digest = hmac.new(digest, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(digest, text.encode(), hashlib.sha256).hexdigest()
    return f"AWS4-HMAC-SHA256 Credential={key}/{scope}, SignedHeaders={names}, Signature={signature}"


class Aws:
    def __init__(self, env):
        self.role = env["AWS_ROLE_ARN"]
        self.region = env["AWS_REGION"]
        self.cluster = env["ECS_CLUSTER"]
        self.token_file = env["AWS_WEB_IDENTITY_TOKEN_FILE"]
        self.sts = env.get("AWS_STS_URL", f"https://sts.{self.region}.amazonaws.com")
        self.ecs = env.get("AWS_ECS_URL", f"https://ecs.{self.region}.amazonaws.com")
        self.keys, self.keys_until = (), 0.0

    def credentials(self):
        """The provider's own way in: the pod's token for one hour of the role."""
        if time.monotonic() >= self.keys_until:
            form = urllib.parse.urlencode({
                "Action": "AssumeRoleWithWebIdentity",
                "Version": "2011-06-15",
                "RoleArn": self.role,
                "RoleSessionName": "idp-release-checker",
                "DurationSeconds": "3600",
                "WebIdentityToken": read_file(self.token_file),
            }).encode()
            answer = call(self.sts + "/", data=form, load=xml.etree.ElementTree.parse)
            space = "{https://sts.amazonaws.com/doc/2011-06-15/}"
            keys = [answer.findtext(f".//{space}Credentials/{space}{n}") for n in ("AccessKeyId", "SecretAccessKey", "SessionToken")]
            if not all(keys):
                raise ReadError("STS gave no credentials")
            self.keys, self.keys_until = keys, time.monotonic() + 3600 - 300
        return self.keys

    def ask(self, action, question):
        key, secret, token = self.credentials()
        now = dt.datetime.now(dt.timezone.utc)
        body = json.dumps({"cluster": self.cluster, **question}).encode()
        headers = {
            "Host": urllib.parse.urlsplit(self.ecs).netloc,
            "Content-Type": "application/x-amz-json-1.1",
            "X-Amz-Date": now.strftime("%Y%m%dT%H%M%SZ"),
            "X-Amz-Security-Token": token,
            "X-Amz-Target": f"{ECS_TARGET}.{action}",
        }
        headers["Authorization"] = sign("POST", headers, body, self.region, "ecs", key, secret, now)
        try:
            return mapping(call(self.ecs + "/", data=body, headers=headers))
        except urllib.error.HTTPError:
            # ECS answers 400 for a refused token and for much else, so any
            # refusal costs one new token, at most one a round.
            self.keys_until = 0.0
            raise

    def names(self):
        found, question = [], {"maxResults": 100}
        for _ in range(MAX_PAGES):
            page = self.ask("ListServices", question)
            if not isinstance(page.get("serviceArns"), list):
                raise ReadError("answer has no service list")
            found += [str(arn).rpartition("/")[2] for arn in page["serviceArns"]]
            if not page.get("nextToken"):
                return sorted({name for name in found if name.startswith(NAME_PREFIX)})
            question["nextToken"] = page["nextToken"]
        raise ReadError("service list does not end")

    def services(self):
        names, found = self.names(), []
        for start in range(0, len(names), BATCH):
            asked = names[start:start + BATCH]
            page = self.ask("DescribeServices", {"services": asked})
            if not isinstance(page.get("services"), list):
                raise ReadError("answer has no services")
            # Keep what is read, not the hundred events ECS sends with each.
            part = [{k: mapping(s).get(k) for k in ("serviceName", "status", "deployments")} for s in page["services"]]
            gone = 0
            for failure in page.get("failures") or []:
                # Deleted since it was listed. Anything else is a failed read.
                if mapping(failure).get("reason") != "MISSING":
                    raise ReadError("a service could not be described")
                gone += 1
            if len(part) + gone != len(asked) or not {s["serviceName"] for s in part} <= set(asked):
                raise ReadError("answer is not for the services asked about")
            found += part
        return found


class State:
    """The one EnvironmentConfig this ServiceAccount may read and update."""

    def __init__(self, env):
        host = env.get("KUBERNETES_API_URL") or (
            f"https://{env['KUBERNETES_SERVICE_HOST']}:{env.get('KUBERNETES_SERVICE_PORT', '443')}"
        )
        self.url = host + STATE_PATH
        self.dir = env.get("SERVICE_ACCOUNT_DIR", SERVICE_ACCOUNT)
        self.context = None
        if host.startswith("https"):
            self.context = ssl.create_default_context(cafile=f"{self.dir}/ca.crt")

    def headers(self):
        return {"Authorization": f"Bearer {read_file(self.dir + '/token')}", "Content-Type": "application/json"}

    def read(self):
        return call(self.url, headers=self.headers(), context=self.context)

    def write(self, config, releases):
        config["data"] = {"awsReleases": releases}
        call(self.url, data=json.dumps(config).encode(), headers=self.headers(), method="PUT", context=self.context)


def round_once(aws, state, now):
    services = aws.services()
    config = state.read()
    old = mapping(config.get("data")).get("awsReleases")
    new = build(services, old, now)
    if should_write(old, new, now):
        state.write(config, new)
    return new


def error_code(error):
    """AWS's short error code, such as AccessDeniedException, and nothing else."""
    try:
        text = error.read(4096).decode("utf-8", "replace")
    except Exception:  # the status alone is enough
        return ""
    found = re.search(r'"__type"\s*:\s*"(?:[\w.]+#)?([A-Za-z]{1,60})"|<Code>([A-Za-z]{1,60})</Code>', text)
    return " " + (found.group(1) or found.group(2)) if found else ""


def main():
    aws, state = Aws(os.environ), State(os.environ)
    last = None
    while True:
        try:
            result = round_once(aws, state, dt.datetime.now(dt.timezone.utc))
            line = "ok " + " ".join(f"{n}={s['state']}" for n, s in sorted(result["services"].items()))
        except urllib.error.HTTPError as error:
            line = f"read failed, nothing written: HTTP {error.code}{error_code(error)}"
        except Exception as error:  # any failure means no write, and the result goes stale
            line = f"read failed, nothing written: {type(error).__name__}"
        if line != last:
            print(f"{stamp(dt.datetime.now(dt.timezone.utc))} {line}", flush=True)
            last = line
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    sys.exit(main())
