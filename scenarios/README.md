# Scenario runner

Runs one scenario from [docs/acceptance.md](../docs/acceptance.md) on one cloud and writes the record described in [contracts/README.md](../contracts/README.md).

```
node scenarios/run.mjs B4 --cloud gcp                          # the plan, changes nothing
node scenarios/run.mjs B4 --cloud gcp --live --merge --pr 63   # the real run
node scenarios/run.mjs judge <recording directory>             # judge a recording again
```

It needs Node 20 or later, `npm ci --prefix tests`, and logged in `gh`, `kubectl` and cloud CLIs. The GCP project ID comes from `IDP_GCP_PROJECT` or the Terraform output.

## What a run may change

Without `--live` it prints every step and calls nothing. A live run names the scenario and the cloud, and each kind of change has its own flag. A missing flag is refused before the first step.

| Flag | Allows |
|---|---|
| `--open-pr` | a branch and pull request with the claim change. Not needed when `--pr` names an open one |
| `--merge` | merging that pull request once every required check is there and green, and asking Argo to look now |
| `--apply` | the throwaway old-password proof, and one new row |
| `--delete` | retiring the claims, one Argo sync with prune, and removing the throwaway |

There is no step for the final teardown. Stopping the control plane and the shared network stays a separate, manual act.

## Scenarios

B1, B2, B3, B4, B8 and B10 run on aws, azure and gcp. B5, B6 and B9 report inconclusive, because the status API, `validate-claim` and the copilot they test do not exist yet.

The service page does not exist yet either, so B2 and B3 are inconclusive in the default scope. `--scope cloud` leaves out the service page and the pipeline health gate. The report then carries a check that says it is not a full pass.

## How it decides

- Ready means the cloud's own API shows a new revision, ready, on the digest. The claim is compared with that, never trusted.
- No evidence is not-observed, which makes the run inconclusive. A failed read is recorded as a failed read, and never counts as nothing left.
- Polls run every 2 seconds. The longest silence is recorded, and more than 15 seconds is not enough to say the service stayed up. A laptop that sleeps shows up there.
- The old password must log in before the rotation is merged. Afterwards only the database's own 28P01 counts as refused, searched in full log lines.
- The throwaway is removed only when the old-password evidence is complete. B10 starts only when the other five scenarios have a report that is not inconclusive, or `--accept` names the exception.
- An outage during B8 is a finding in the report, not a failure, because the acceptance text sets no target.

## Files

Raw recordings and reports go to `~/.idp-scenarios`, outside the repository, because recordings hold real identifiers. Reports are masked, scanned and checked against the schema first. If any of the three fails, no report is written.

`node --test scenarios/tests/` replays the runs of 2026-12-23 and 2026-12-24, and walks the live path against stand-ins for the CLIs. It takes a little over two minutes and needs no login.
