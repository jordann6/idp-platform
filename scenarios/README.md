# Scenario runner

Runs one scenario from [docs/acceptance.md](../docs/acceptance.md) on one cloud and writes the record described in [contracts/README.md](../contracts/README.md).

```
node scenarios/run.mjs B4 --cloud gcp                          # the plan, changes nothing
node scenarios/run.mjs B4 --cloud gcp --live --merge --pr 63   # the real run
node scenarios/run.mjs judge <recording directory>             # judge a recording again
```

It needs Node 20 or later, `npm ci --prefix tests`, and logged in `gh`, `kubectl`, `terraform` and cloud CLIs. The account, subscription or project comes from the Terraform outputs in `bootstrap/<cloud>/crossplane-auth`, and a login to another one stops the run before it starts. B10 and `finish` check the AWS account on every cloud, because ECR Public is there. In a checkout without Terraform state, set `IDP_TERRAFORM_ROOT` to the one that has it.

## What a run may change

Without `--live` it prints every step and calls nothing. A live run names the scenario and the cloud, and each kind of change has its own flag. A missing flag is refused before the first step.

| Flag | Allows |
|---|---|
| `--open-pr` | a branch and pull request with the claim change. Not needed when `--pr` names an open one, except in B1, which always opens its deploy |
| `--merge` | merging that pull request once every required check is there and green, and asking Argo to look now |
| `--apply` | the throwaway old-password proof, and one new row |
| `--delete` | retiring the claims, one Argo sync with prune, and removing this run's own throwaway |

A pull request is merged only if it targets main, holds exactly the change the runner computed from main, and still has the head commit that was checked. A branch that is behind is updated from main, and then everything is read and checked again. Main also needs an approval. The runner merges with the administrator rights of the person who gave `--merge`, which stands for that approval and does not get past the required checks.

Ctrl-C, SIGTERM and SIGHUP stop the run. A change that was already sent runs to its end, because each command has a process group of its own, and what became of it is recorded. After that no change is started. The one exception is the removal of a throwaway this run created, by its exact saved name. It stays when the old-password evidence is still needed, and the report lists it. Names are saved before each create, so a killed run still says what it may have left. After a create that failed, the runner looks for two more minutes before it calls the throwaway removed.

When GitHub does not say what became of a merge that was sent, the report says "merge state unknown", the run is inconclusive and the throwaway stays.

There is no step for the final teardown. Stopping the control plane and the shared network stays a separate, manual act.

## Scenarios

B1, B2, B3, B4, B8 and B10 run on aws, azure and gcp. B5, B6, B7 and B9 report inconclusive, because what they test is not wired in yet.

The service page and the pipeline result cannot be read yet, so B2 and B3 are inconclusive. `--scope cloud` adds a second verdict on the claim and the cloud alone. It never changes the result, and it does not count for a release. The file name, the title and the console say so.

Not covered by the runner, and named in the B1, B2 and B3 reports.

- On Azure, a broken release of an app that is at zero replicas, and what the claim says about a healthy app that is idle at zero.
- On AWS, a first release, healthy or broken. ECS then has no earlier deployment to go back to.

Also not covered, and named in the report of the scenario. Look at these by hand.

- B1, that the catalog entry of the new service exists, and that CI published through idp-ci-publish. The runner sees the image and a green run on main, not which run pushed it.
- B1, PolicyReports on composed kinds that no policy matches, such as Secrets and IAM roles. Kyverno writes none for them. The report lists the kinds.
- B4, that `--digest` is really the previous digest.
- B8, that no secret value is in Git, Terraform state or a pull request.
- B10 on Azure, whether the deleted vault secret was also purged.

B10 ends in two parts. The runner never deletes a repository or its images. It prints the two commands, and the report stays inconclusive. After they were run by hand, `finish` looks at everything again, changes nothing and writes a new report. It also takes a B10 that ended with "merge state unknown", or that was stopped after the database merge. `gh` has to be logged in as it was before the removal, with a classic token that has the `repo` scope, because a token that cannot see a private repository gets an empty list and not an error. A fine-grained token names no scopes, so B10 and `finish` refuse it. A login that lost its rights in the organization in between is not noticed. It reads the pull request, and goes on only when both retirements are merged at the commits that were checked and the claims are pruned. Otherwise it says what to do by hand.

```
node scenarios/run.mjs finish <recording directory>
```

## How it decides

- Ready means the cloud's own API shows a new revision, ready, on the digest. The claim is compared with that, never trusted. On Azure the `azure-release-state` object is a third reading. It has to be fresh and agree.
- No evidence is not-observed, which makes the run inconclusive. A failed read is recorded as a failed read, and never counts as nothing left. A list that is read to show absence also fails on any warning on stderr, and on a namespace that is not there.
- The difference between this computer's clock and GitHub's is measured at the start and the end and corrected. Unknown, more than 30 seconds, or a change during the run gives no pass.
- Polls run every 2 seconds. The longest silence is recorded, and more than 15 seconds is not enough to say the service stayed up. A laptop that sleeps shows up there.
- "Released once" counts provider updates in the cloud audit log for 15 minutes after the failure or the ECS rollback. Only updates of this service count, and on AWS only changes to its own listener rule, unless an event does not say whose it is. More than one is a fail. The log has to hold an event later than the end of that watch, and it has to be read after its known lag, 15 minutes on AWS, 20 on Azure and 15 on GCP. The sources are beside the numbers in `lib/judge.mjs`. Google publishes no figure for audit logs, so that one is a cautious choice. In a quiet account none may come, and then the check stays not-observed.
- The old password must log in before the rotation is merged. Afterwards every attempt must be refused with the database's own 28P01, in a complete log.
- A cloud identifier in any status message of a broken release fails B3, also when a later message is clean.
- B10 notes the service, database, secret and identity by name, and the repository in GitHub and ECR Public, before it removes anything, and judges each as gone by that name. It reads the orphan check from a fresh checkout of main. A throwaway of any B8 run that is still there counts as left behind, on AWS its running task.
- B10 starts only when the other five scenarios have a report about the same deployment of the service that is not inconclusive. `--accept` names an exception. The report lists the runs it relied on and each exception.
- An outage during B8 is a finding in the report, not a failure, because the acceptance text sets no target.

`judge` and a live run exit 0 only on pass.

## Files

Recordings and reports go to `~/.idp-scenarios`, outside the repository. **A recording is not safe to publish.** It holds raw command output, with real identifiers. Reports are masked, scanned and checked against the schema first, and give fixed reasons instead of raw errors. If any of the three fails, no report is written. A report is never overwritten.

## Tests

```
node --test scenarios/tests/*.test.mjs
node scenarios/tests/mutate.mjs
```

The first replays the runs of 2026-12-23 and 2026-12-24, and walks the live path against stand-ins for the CLIs. It takes a few minutes and needs no login. The second breaks one line at a time in a copy and checks that a test notices.

The GCP B3 replay fails on the sanitized reason. The first messages of that run carried the project ID until PR 64 was merged, and the runner counts them, while the acceptance text records the fix. The AWS B8 replay is inconclusive. The running app's own refusals with 28P01 are on file, but the throwaway's log, its login before the rotation, and the write and read of row 2 were not kept.
