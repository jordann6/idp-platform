"""Azure app cleaner (ADR-0022 amendment of 2026-12-26).

When the first create of a container app fails, Azure keeps the app as Failed
and refuses to list its secrets. The Crossplane provider lists them on every
read, so it can then neither retry, nor update, nor delete the app. Once the
app is gone the provider reads "not found" and goes on by itself.

This deletes such an app, and only an app that was never ready, so it can never
take down something that served. It has its own identity, because the readiness
checker must not be able to change anything in Azure. The Azure and Kubernetes
calls are the checker's own code, mounted next to this file.

Logs carry app names, an error type and an HTTP status only.
"""
import datetime as dt
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import checker
from checker import mapping, parse, stamp

POLL_SECONDS = 30
# How long an app has to be stuck before each try, so that a pull limit has
# time to pass. After the last one the operator is needed.
WAITS = (120, 300, 900)
# Nobody looked for longer than this, so no time is counted across the gap.
GAP_SECONDS = 300
STATE_PATH = "/apis/apiextensions.crossplane.io/v1beta1/environmentconfigs/azure-cleaner-state"
OBJECTS_PATH = "/apis/containerapp.azure.m.upbound.io/v1beta1/containerapps"
EXTERNAL_NAME = "crossplane.io/external-name"
RELEASE = "platform.jordandesigns.io/release"
OURS = {"Project": "idp-platform", "ManagedBy": "crossplane"}


def never_ready(app):
    """Azure ended the create as Failed and no revision was ever ready.

    An answer without the field that names the ready revision says nothing, so
    it does not count. Null and empty both mean none.
    """
    props = mapping(app.get("properties"))
    tags = mapping(app.get("tags"))
    return (
        props.get("provisioningState") == "Failed"
        and "latestReadyRevisionName" in props
        and not props["latestReadyRevisionName"]
        and all(tags.get(k) == v for k, v in OURS.items())
    )


def owner(app, objects):
    """The one cluster object that manages this app and cannot read it, or None."""
    named = [o for o in objects if mapping(mapping(o.get("metadata")).get("annotations")).get(EXTERNAL_NAME) == app["name"]]
    if len(named) != 1:
        return None
    meta, spec = mapping(named[0].get("metadata")), mapping(named[0].get("spec"))
    if meta.get("namespace") != mapping(app.get("tags")).get("Team"):
        return None
    if mapping(meta.get("annotations")).get("crossplane.io/paused") == "true":
        return None
    # Without these the provider would not finish the job after the delete.
    policies = spec.get("managementPolicies") or ["*"]
    if not {"*", "Delete" if meta.get("deletionTimestamp") else "Create"} & set(policies):
        return None
    for condition in mapping(named[0].get("status")).get("conditions") or []:
        if condition.get("type") == "Synced":
            blocked = condition.get("status") == "False" and "ResourceNotProvisioned" in (condition.get("message") or "")
            return named[0] if blocked else None
    return None


def plan(apps, objects, old, now):
    """The new state, and the names of the apps that are due for a delete.

    An entry lives as long as the cluster object asks for the same release and
    the app was never ready, so the tries are still known when the app comes
    back and fails again.
    """
    old = mapping(old)
    seen = parse(old.get("observedAt"))
    gap = not seen or seen > now or (now - seen).total_seconds() > GAP_SECONDS
    before = mapping(old.get("apps"))
    in_azure = {a["name"]: a for a in apps}
    entries, due = {}, []
    for thing in objects:
        meta = mapping(thing.get("metadata"))
        name = mapping(meta.get("annotations")).get(EXTERNAL_NAME)
        release = mapping(meta.get("annotations")).get(RELEASE) or ""
        if not name or name in entries:
            continue
        entry = mapping(before.get(name))
        if entry.get("release") != release:
            entry = {}
        tries = entry.get("tries")
        tries = tries if isinstance(tries, int) and tries >= 0 else 0
        app = in_azure.get(name)
        stuck = bool(release and app and never_ready(app) and owner(app, objects))
        if not stuck:
            # Once ready, or never tried, there is nothing to remember.
            if tries and not (app and mapping(app.get("properties")).get("latestReadyRevisionName")):
                entries[name] = {"release": release, "tries": tries, "state": "waiting"}
            continue
        since = None if gap else parse(entry.get("stuckSince"))
        since = min(since or now, now)
        leaving = bool(meta.get("deletionTimestamp"))
        last = tries >= len(WAITS)
        # A claim that is being removed is not tried again, only cleared.
        wait = WAITS[0] if leaving else None if last else WAITS[tries]
        entries[name] = {"release": release, "tries": tries, "stuckSince": stamp(since),
                         "state": "gave-up" if wait is None else "stuck"}
        if wait is not None and (now - since).total_seconds() >= wait:
            due.append(name)
    # Left alone, and named in the log, because nothing else would show it.
    unclear = sorted(a["name"] for a in apps if mapping(a.get("properties")).get("provisioningState") == "Failed"
                     and "latestReadyRevisionName" not in a["properties"])
    return {"observedAt": stamp(now), "expiresAt": stamp(now + dt.timedelta(seconds=GAP_SECONDS)), "apps": entries, "unclear": unclear}, due


class Azure(checker.Azure):
    def url(self, name):
        path, query = self.path.split("?")
        return f"{self.arm}{path}/{urllib.parse.quote(name, safe='')}?{query}"

    def app(self, name):
        return checker.call(self.url(name), headers={"Authorization": f"Bearer {self.bearer()}"})

    def delete(self, name):
        request = urllib.request.Request(self.url(name), headers={"Authorization": f"Bearer {self.bearer()}"}, method="DELETE")
        with urllib.request.build_opener(checker.NoRedirect).open(request, timeout=10):
            pass  # accepted, and the body can be empty


class State(checker.State):
    """The one EnvironmentConfig this ServiceAccount may update."""

    def __init__(self, env):
        super().__init__(env)
        self.objects_url = self.url.removesuffix(checker.STATE_PATH) + OBJECTS_PATH
        self.url = self.url.removesuffix(checker.STATE_PATH) + STATE_PATH

    def objects(self):
        answer = checker.call(self.objects_url, headers=self.headers(), context=self.context)
        if not isinstance(answer.get("items"), list) or mapping(answer.get("metadata")).get("continue"):
            raise checker.ReadError("not the whole object list")
        return answer["items"]

    def save(self, config, cleanups):
        # Carries the resourceVersion it was read with, so a second writer is
        # refused. The answer has the version for the next write.
        return checker.call(self.url, data=checker.json.dumps({**config, "data": {"azureCleanups": cleanups}}).encode(),
                            headers=self.headers(), method="PUT", context=self.context)


def round_once(azure, state, now):
    apps = azure.apps()
    if not all(isinstance(a, dict) and a.get("name") for a in apps):
        raise checker.ReadError("app without a name")
    objects = state.objects()
    config = state.read()
    old = mapping(config.get("data")).get("azureCleanups")
    new, due = plan(apps, objects, old, now)
    # One delete a round, so a mistake cannot take many apps at once.
    if not due:
        # On a change, and once a minute to move expiresAt forward.
        if checker.should_write(old, new, now):
            state.save(config, new)
        return new, None
    name = due[0]
    entry = new["apps"][name]
    listed = next(a for a in apps if a["name"] == name)
    # Counted before it is sent, so a crash cannot forget a delete.
    counted = {**entry, "tries": entry["tries"] + 1, "state": "waiting"}
    del counted["stuckSince"]
    config = state.save(config, {**new, "apps": {**new["apps"], name: counted}})
    again = azure.app(name)
    # Read again right before. Anything that changed since the list stops it.
    same = again.get("name") == name and never_ready(again) and again.get("tags") == listed.get("tags") \
        and mapping(again.get("systemData")).get("lastModifiedAt") == mapping(listed.get("systemData")).get("lastModifiedAt")
    refused = None
    if same:
        try:
            azure.delete(name)
            return new, name
        except urllib.error.HTTPError as error:
            if not 400 <= error.code < 500:
                raise
            refused = error
    # Not sent, or refused by Azure, so it was no try.
    state.save(config, {**new, "apps": {**new["apps"], name: {**entry, "stuckSince": stamp(now)}}})
    if refused:
        raise refused
    return new, None


def main():
    azure, state = Azure(os.environ), State(os.environ)
    last = None
    while True:
        try:
            result, deleted = round_once(azure, state, dt.datetime.now(dt.timezone.utc))
            line = "ok " + " ".join(f"{n}={e['state']}/{e['tries']}" for n, e in sorted(result["apps"].items()))
            if result["unclear"]:
                line += f" failed, but Azure does not say whether it was ever ready: {' '.join(result['unclear'])}"
            if deleted:
                line = f"deleted {deleted}, which was never ready"
        except urllib.error.HTTPError as error:
            line = f"round failed: HTTP {error.code}"
        except Exception as error:  # nothing is deleted in a round that fails before the delete
            line = f"round failed: {type(error).__name__}"
        if line != last:
            print(f"{stamp(dt.datetime.now(dt.timezone.utc))} {line}", flush=True)
            last = line
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    sys.exit(main())
