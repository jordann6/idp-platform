"""Azure release readiness checker (ADR-0022 amendment of 2026-12-24).

Reads the container apps in one resource group from Azure Resource Manager and
writes, for each app, whether the revision that carries its Release tag is
ready. xwebservice-azure reads the result from the EnvironmentConfig
azure-release-state. The checker decides nothing about a claim, holds no
stored credential, and can change nothing in Azure.

A round that fails anywhere writes nothing. The last result then passes its
expiresAt, and the Composition reports the release as unknown, never as ready.
Logs carry an error type and HTTP status only, because URLs and Azure error
bodies hold the subscription ID.
"""
import datetime as dt
import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

POLL_SECONDS = 15
# contracts/README.md: a source older than 5 minutes is stale.
FRESH_SECONDS = 300
# Unchanged results are written again this often, to move expiresAt forward.
REFRESH_SECONDS = 60
# How long Azure may show a release whose revision is not ready before it is
# reported failed. The startup probe allows 50 s, live runs were ready in under
# 45 s, and Azure gave up on the broken revision of 2026-12-23 after 5 min.
READY_TIMEOUT_SECONDS = 600
API_VERSION = "2025-01-01"
STATE_PATH = "/apis/apiextensions.crossplane.io/v1beta1/environmentconfigs/azure-release-state"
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


def judge(app, previous, now):
    """One app's entry: its release, revision names, and state.

    ready       Azure ended the update and the latest revision is the ready one
    failed      Azure ended the update as Failed or Canceled
    pending     not ready yet, since notReadySince
    not-ready   still not ready READY_TIMEOUT_SECONDS after this revision of
                this release was first seen

    provisioningState is part of ready. In the first seconds of an update Azure
    already returns the new tag while both revision names are still the old
    release's, and only provisioningState (InProgress) gives that away.
    """
    props = mapping(app.get("properties"))
    release = mapping(app.get("tags")).get("Release") or ""
    update = props.get("provisioningState") or ""
    latest = props.get("latestRevisionName") or ""
    ready = props.get("latestReadyRevisionName") or ""
    entry = {"release": release, "latestRevision": latest, "readyRevision": ready, "provisioningState": update}
    if release and latest and latest == ready and update == "Succeeded":
        return {**entry, "state": "ready"}
    if update in ("Failed", "Canceled"):
        return {**entry, "state": "failed"}
    since = now
    previous = mapping(previous)
    if previous.get("release") == release and previous.get("latestRevision") == latest:
        since = min(parse(previous.get("notReadySince")) or now, now)
    late = (now - since).total_seconds() >= READY_TIMEOUT_SECONDS
    return {**entry, "state": "not-ready" if late else "pending", "notReadySince": stamp(since)}


def build(apps, old, now):
    # A result that expired before this round leaves a gap in which nobody
    # looked, so no time is counted across it.
    old = mapping(old)
    until = parse(old.get("expiresAt"))
    before = mapping(old.get("apps")) if until and until > now else {}
    result = {}
    for app in apps:
        if not isinstance(app, dict) or not app.get("name"):
            raise ReadError("app without a name")
        result[app["name"]] = judge(app, before.get(app["name"]), now)
    return {
        "observedAt": stamp(now),
        "expiresAt": stamp(now + dt.timedelta(seconds=FRESH_SECONDS)),
        "apps": result,
    }


def should_write(old, new, now):
    old = mapping(old)
    if old.get("apps") != new["apps"]:
        return True
    seen, until = parse(old.get("observedAt")), parse(old.get("expiresAt"))
    if not seen or not until:
        return True
    # Times ahead of what this clock would write mean it was set back.
    if seen > now or until > now + dt.timedelta(seconds=FRESH_SECONDS):
        return True
    return (now - seen).total_seconds() >= REFRESH_SECONDS


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """urllib would send the token on to the new address. A redirect fails."""

    def redirect_request(self, *args, **kwargs):
        return None


def call(url, data=None, headers=None, method=None, context=None):
    request = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=context))
    with opener.open(request, timeout=10) as response:
        return json.load(response)


def read_file(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read().strip()


class Azure:
    def __init__(self, env):
        self.tenant = env["AZURE_TENANT_ID"]
        self.client = env["AZURE_CLIENT_ID"]
        self.token_file = env["AZURE_FEDERATED_TOKEN_FILE"]
        self.login = env.get("AZURE_LOGIN_URL", "https://login.microsoftonline.com")
        self.arm = env.get("AZURE_ARM_URL", "https://management.azure.com")
        self.path = (
            f"/subscriptions/{env['AZURE_SUBSCRIPTION_ID']}/resourceGroups/{env['AZURE_RESOURCE_GROUP']}"
            f"/providers/Microsoft.App/containerApps?api-version={API_VERSION}"
        )
        self.token, self.token_until = "", 0.0

    def bearer(self):
        if time.monotonic() >= self.token_until:
            form = urllib.parse.urlencode({
                "grant_type": "client_credentials",
                "client_id": self.client,
                "scope": "https://management.azure.com/.default",
                "client_assertion_type": "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
                "client_assertion": read_file(self.token_file),
            }).encode()
            answer = call(f"{self.login}/{self.tenant}/oauth2/v2.0/token", data=form)
            self.token = answer["access_token"]
            self.token_until = time.monotonic() + max(int(answer.get("expires_in", 0)) - 300, 0)
        return self.token

    def apps(self):
        found, url = [], self.arm + self.path
        while url:
            # The token only ever goes to Resource Manager.
            if not url.startswith(self.arm + "/"):
                raise ReadError("next page is on another host")
            try:
                page = call(url, headers={"Authorization": f"Bearer {self.bearer()}"})
            except urllib.error.HTTPError as error:
                if error.code == 401:
                    self.token_until = 0.0
                raise
            if not isinstance(page.get("value"), list):
                raise ReadError("answer has no app list")
            found += page["value"]
            url = page.get("nextLink")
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
        config["data"] = {"azureReleases": releases}
        call(self.url, data=json.dumps(config).encode(), headers=self.headers(), method="PUT", context=self.context)


def round_once(azure, state, now):
    apps = azure.apps()
    config = state.read()
    old = mapping(config.get("data")).get("azureReleases")
    new = build(apps, old, now)
    if should_write(old, new, now):
        state.write(config, new)
    return new


def main():
    azure, state = Azure(os.environ), State(os.environ)
    last = None
    while True:
        try:
            result = round_once(azure, state, dt.datetime.now(dt.timezone.utc))
            line = "ok " + " ".join(f"{n}={a['state']}" for n, a in sorted(result["apps"].items()))
        except urllib.error.HTTPError as error:
            line = f"read failed, nothing written: HTTP {error.code}"
        except Exception as error:  # any failure means no write, and the result goes stale
            line = f"read failed, nothing written: {type(error).__name__}"
        if line != last:
            print(f"{stamp(dt.datetime.now(dt.timezone.utc))} {line}", flush=True)
            last = line
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    sys.exit(main())
