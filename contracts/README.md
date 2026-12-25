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

    scripts/validate-claim [--team <team>] [--output text|json] [--offline] [--] <file>...

| Exit | Result | Meaning |
|---|---|---|
| 0 | valid | Every check ran and passed |
| 1 | refused | At least one check refused the claim |
| 2 | error | A check could not run. Callers treat this as a refusal |
| 3 | valid-offline | `--offline` was given, and every check but image-signature passed. The claim can still be refused, so this is not a pass |

- Checks, in order. parse, schema (the XRD, unknown fields included), context (the namespace is the caller's team and the cloud is that team's), pairing (claim and catalog entity agree), policy (every admission policy that runs offline) and image-signature.
- image-signature needs the network. Without it the check is an error, not a pass. Only `--offline` turns it into skipped, and CI never passes that flag when it judges a claim (its test suites do, and expect 3). The result is then valid-offline with exit 3, never valid with exit 0, so a caller that accepts only 0 or only valid cannot take one for the other.
- Backstage and the copilot pass `--team` from the authenticated session, never from the request text.
- Only Database and WebService are accepted. Any other kind is refused.
- A claim is a strict subset of YAML, because Argo CD reads it with a different parser. It holds printable ASCII and newlines, one document with no `---`, and no tag, anchor, alias, merge key, null, or number or word that YAML versions read differently (yes, 010). Kyverno then reads the raw file, and its reading must equal the checker's. The one field that can need another character is an env value, which writes it as a double-quoted escape.
- A claim sets only what the templates write. In metadata that is name and namespace, and in spec.crossplane it is the cloud label. The file is named after the claim, is a regular file, and is at most 64 KB.
- `scripts/check-claim-entities.sh` refuses anything else under claims/, because Argo CD would load it.
- In CI a changed claim must pass the base commit's validator, with the base's policies, XRDs and npm packages, and then this commit's. The base commit judges before any other code from the pull request runs, and its refusal ends the job. A rule change that a claim needs is merged first.
- Only a pull request into main can pass the templates job. A check result stays with its commit, so one from another branch would survive a switch to main. After switching the target, close and open the pull request again.

Known gaps

- Admission does not refuse claim annotations, labels, finalizers, ownerReferences or the other spec.crossplane fields. Only this script does, so someone who writes to the cluster directly can still pause a claim or pick a Composition revision. An admission policy for them is planned as its own change.
- A pull request that edits any script the templates job runs needs a reviewer. The workflow (the pinned CLI versions included) and scripts/ci-validate-claims.sh come from the pull request itself, so an edit there can switch the base commit's judgement off. An edit to any other script, test or npm package in that job runs only after that judgement, but it can weaken this commit's own checks, and those are the base's rules once merged.
- Rules that compare with the live object (region and engineVersion never change, credentialGeneration only rises) are judged by the cluster only.

## Scenario report

One file per scenario, cloud and run (scenario-report.schema.json), next to a readable copy. This is the record docs/acceptance.md asks for.

- result is pass only when every check passed. A check with no evidence is not-observed, which makes the run inconclusive and never a pass.
- availability records the longest gap between polls, because a poll that slept proves nothing about the gap.
- A failed run is kept. A rerun gets a new runId.
- The runner writes a report only after the ID scan is clean, so sanitized is always true.
- scope is a second verdict on part of the scenario, such as the claim and the cloud without the service page. result always covers the whole scenario, and only result counts for a release.
- findings lists facts that need a follow-up but do not decide the result. accepted names each scenario whose missing evidence the operator accepted, with the reason, and basedOn names the runs the report relied on. deployment ties reports to one deployment of the service.
- cleanup.reason says why a cleanup did not run or what is left to do.
