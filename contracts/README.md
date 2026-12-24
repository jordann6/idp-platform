# Platform contracts

The shapes that Backstage, the copilot, the CLI and CI build against. The schemas in this folder are the contract, and the files in examples/ validate against them (scripts/check-contracts.sh). A breaking change gets a new apiVersion. ADR-0030 records why.

## Status API, v1

Read only. It answers from the cluster and never holds a cloud credential.

| Request | Answer |
|---|---|
| GET /v1/teams/{team}/services | `{"items": [ServiceStatus], "truncated": false}` (status-list.schema.json) |
| GET /v1/teams/{team}/services/{name} | ServiceStatus (status-service.schema.json) |
| GET /healthz | 200 when the process runs. No cluster detail |

| Code | Meaning. The body is `{"error": "<text>"}` (status-error.schema.json) |
|---|---|
| 401 | No valid token, a malformed one included |
| 403 | A valid token that is not this team's |
| 404 | No such service in the caller's own team |
| 429 | Too many requests at once. Retry-After says when to try again |
| 503 | The token or the claims could not be read, or the answer took longer than 15 seconds. It says nothing about the services |

- The team comes from the verified caller token, never from a header or query the caller sets. A path for any other team answers 403 before the cluster is read, whether or not the service exists. No token answers 401. An unknown name in the caller's own team answers 404.
- Each team is read through that team's own read-only ServiceAccount, which cannot read Secrets. The API has no route that returns a Secret, a connection string or an environment value.
- Signals stay separate. gitops, infrastructure and health are never merged into one state. A source that cannot be read is unknown, and one older than 5 minutes is stale. Neither is ever ok.
- observedAt is when the source itself last looked, and never when the API read it. It is null when the source does not say. Crossplane and the cloud providers do not, so for those a stopped controller reads unknown, and an old reading cannot be told from a new one.
- A list holds at most 50 services. truncated is true when the team has more. Each one can still be asked for by name.
- release.state is about the whole spec of the claim and not only its digest. A change of an environment value, a port, a size or a database is a new release, and until it is confirmed the state is not released, even when requestedDigest and runningDigest are the same. A health path or a visibility counts too, and is not released before the cloud's own state shows it. On AWS no source confirms that running tasks pass a changed health path, so there released means that the change is applied. owner, costCenter and environment are only tags and are not compared.
- A service that is being deleted is never released. It reads unknown with reason Deleting.
- cloud is unknown for a claim that names none of the three clouds. Admission refuses such a claim.
- release.state is released only when the cloud confirms the new revision is ready (confirmation ready). A cloud that only confirms it accepted the change reads rolling-out with confirmation accepted. This is the Azure B3 failure of 2026-12-24.
- A reason is one of a fixed set and a message is the fixed text for it. Text from a controller is never passed on, because it can hold a rejected value. Messages carry no account, subscription, tenant or project ID, no URL with one, and no address.

## scripts/validate-claim

    scripts/validate-claim [--team <team>] [--output text|json] <file>...

| Exit | Result | Meaning |
|---|---|---|
| 0 | valid | Every check ran and passed |
| 1 | refused | At least one check refused the claim |
| 2 | error | A check could not run. Callers treat this as a refusal |

- Checks, in order. parse, schema (the XRD, unknown fields included), context (the namespace is the caller's team and the cloud is that team's), pairing (claim and catalog entity agree), policy (every admission policy that runs offline) and image-signature.
- image-signature needs the network. Without it the check is an error, not a pass. Only `--offline` turns it into skipped, and CI never passes that flag.
- Backstage and the copilot pass `--team` from the authenticated session, never from the request text.
- Only Database and WebService are accepted. Any other kind is refused.

## Scenario report

One file per scenario, cloud and run (scenario-report.schema.json), next to a readable copy. This is the record docs/acceptance.md asks for.

- result is pass only when every check passed. A check with no evidence is not-observed, which makes the run inconclusive and never a pass.
- availability records the longest gap between polls, because a poll that slept proves nothing about the gap.
- A failed run is kept. A rerun gets a new runId.
- The runner writes a report only after the ID scan is clean, so sanitized is always true.
