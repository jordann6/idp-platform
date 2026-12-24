# Platform contracts

The shapes that Backstage, the copilot, the CLI and CI build against. The schemas in this folder are the contract, and the files in examples/ validate against them (scripts/check-contracts.sh). A breaking change gets a new apiVersion. ADR-0030 records why.

## Status API, v1

Read only. It answers from the cluster and never holds a cloud credential.

| Request | Answer |
|---|---|
| GET /v1/teams/{team}/services | `{"items": [ServiceStatus]}` |
| GET /v1/teams/{team}/services/{name} | ServiceStatus (status-service.schema.json) |
| GET /healthz | 200 when the process runs. No cluster detail |

- The team comes from the verified caller token, never from a header or query the caller sets. A path for any other team answers 403 before the cluster is read, whether or not the service exists. No token answers 401. An unknown name in the caller's own team answers 404.
- Each team is read through that team's own read-only ServiceAccount, which cannot read Secrets. The API has no route that returns a Secret, a connection string or an environment value.
- Signals stay separate. gitops, infrastructure and health are never merged into one state. A source that cannot be read is unknown, and one older than 5 minutes is stale. Neither is ever ok.
- release.state is released only when the cloud confirms the new revision is ready (confirmation ready). A cloud that only confirms it accepted the change reads rolling-out with confirmation accepted. This is the Azure B3 failure of 2026-12-24.
- Messages carry no account, subscription, tenant or project ID, no URL with one, and no address.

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
- scope is a second verdict on part of the scenario, such as the claim and the cloud without the service page. result always covers the whole scenario, and only result counts for a release.
- findings lists facts that need a follow-up but do not decide the result. accepted names each scenario whose missing evidence the operator accepted, with the reason, and basedOn names the runs the report relied on. deployment ties reports to one deployment of the service.
- cleanup.reason says why a cleanup did not run or what is left to do.
