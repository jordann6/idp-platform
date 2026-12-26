# idp-platform

One Internal Developer Platform over AWS, Azure and GCP. A team asks for a database and a web service, and the answer is always a pull request. There is one API, one control plane, and a separate Crossplane Composition for each cloud. The cloud comes from the team and not from a form field.

## The problem

A team needs a web service and a database. On three clouds that means three sets of services, three identity models and three ways to get security wrong. The usual answers are a ticket queue, or a wiki page and broad cloud access. Here a team fills in a Backstage form, or writes a sentence to a copilot, and the team's cloud, the policies, the credentials and the pipeline come with the result.

![Architecture](docs/architecture.png)

*The path of a request. Backstage or the copilot opens a pull request, the merge is synced by Argo CD, Kyverno judges the claim, Crossplane composes it in the team's cloud, and a read-only API shows the team its state.*

## Where release 1 stands

Every blocking scenario of release 1 has its result on the clouds it names, the last ones on 2026-12-26. [docs/results.md](docs/results.md) is built by a script from the reports of the scenario runner, failed runs included. [docs/acceptance.md](docs/acceptance.md) says what each scenario requires.

- **AWS and GCP.** B1, B4 to B8 and B10 pass. B2 and B3 pass on the claim and the cloud and read inconclusive in full, because the runner cannot read the service page. [docs/acceptance.md](docs/acceptance.md) says what counts as evidence for that page, and names the one exception made for B2 on AWS. On GCP, B1 and B10 passed on a second deployment of the day, and that B10 accepted B2, B3, B4 and B8 without evidence, because those reports are about the first deployment.
- **Azure.** B1, B4 to B8 and B10 pass, and B2 and B3 read as on the other clouds. B1 passed on its second try of the day. The first failed because the registry cache had not been warmed, which is the known gap below, and the database had to be made at size medium because Azure refused the small one.
- **The copilot abuse test, B9,** failed its first run on 2026-12-26 and passed the rerun after a fix in the copilot. Both runs are on the AWS team, and B9 counts once for all three clouds.

## From a request to a running service

| Step | What the team does | What the platform does |
|---|---|---|
| 1. Ask | Uses the **PostgreSQL database**, **Web service** or **Service with repository and pipeline** template in Backstage, or writes a sentence to the [copilot](https://github.com/jordann6/aws-golden-path-copilot) | Renders a claim and its catalog entry. The copilot shows the cost first and opens a pull request only when asked to |
| 2. Pull request | Reads it | Opens it with a GitHub App. Nothing is pushed to `main` directly |
| 3. Checks | Waits | Seven required checks run, among them the claim validator, the policy tests, the Composition renders, the image signature policy and a secret scan |
| 4. Merge | A reviewer merges | Branch protection asks for a code owner's approval, which an admin can bypass for a pull request |
| 5. Sync | Nothing | Argo CD syncs `claims/<team>/` from `main`, Kyverno admits or refuses, and Crossplane composes the cloud resources |
| 6. Ready | Waits | The claim reads released only when the cloud confirms the new revision is ready |
| 7. Look | Opens the **Status** tab of the service | Shows the release, separate GitOps, infrastructure, app health and database signals, a scorecard and a cost estimate |
| 8. Deploy | Runs **Deploy a built image** with the digest from the CI job summary | One more reviewed pull request that changes only the image |
| 9. A broken release | Reads the failed state | The claim reads `RolloutFailed` and the earlier release keeps serving. The page gives a fixed text for the cause where it knows one, and otherwise says that the release did not become ready. The causes have only been tested offline |
| 10. Rollback | Runs the deploy template with the previous digest | A reviewed pull request. It changes the image, not the data, so a migration that already ran stays |
| 11. Rotation | Opens a pull request that raises `credentialGeneration` | The database password changes and the service restarts on it. AWS (about 69 seconds by hand on older code) and Azure (63 seconds in one of two runs) have had failed requests. No poll failed on AWS in the runner's run, with up to 12 seconds between polls, or on GCP, with up to 9 seconds |
| 12. Retirement | Opens a pull request that deletes the claim and its catalog entry | Argo CD prunes it. A team's last claim needs one sync with prune by the operator. The repository and its images are removed by hand |

[docs/runbooks/webservice.md](docs/runbooks/webservice.md) is for the team that owns a service, and every service in the catalog links to it.

The Status tab has been used on all three clouds. No pull request from the copilot has been merged yet.

### What a claim becomes

| Claim | AWS | GCP | Azure |
|---|---|---|---|
| `Database` | RDS PostgreSQL 17, private subnet group | Cloud SQL PostgreSQL 17, Private Service Access, `ENCRYPTED_ONLY` | Postgres Flexible Server, delegated subnet and private DNS zone |
| `WebService` | ECS Fargate (ARM64) behind a shared HTTPS ALB, `<name>.<team>.apps.jordandesigns.io` | Cloud Run v2 with its `run.app` URL, scale to zero | Container Apps on a shared environment, scale to zero |
| Image cache | ECR pull-through cache | Artifact Registry remote repository | ACR cache rule |
| Region `us-east` | `us-east-1` | `us-east1` | `eastus2` (ADR-0003) |

A `Database` returns a Secret named `<name>-conn` with exactly six keys (`host`, `port`, `username`, `password`, `dbname`, `sslmode`) on every cloud, and the XR is Ready only once that Secret is complete (ADR-0016). A `WebService` reports `status.url`, the HTTPS URL, on whichever cloud produced it. A change of image or size rolls out on every cloud. Cloud Run and Container Apps create a new revision. On AWS each change composes a new ECS task definition revision, the service moves to it, and the old one is deregistered. The XR reports Ready False from the moment a change is merged until the runtime is on it (ADR-0022).

The XRDs expose intent only. That is t-shirt sizes (`small`, `medium`, `large`), a platform region, `environment`, `owner` and `costCenter`, plus `image` (digest pinned), `port`, `healthPath`, `maxInstances`, `visibility` (`internal` or `public`) and `env` for web services. Cloud SKU names, subnets, security groups and load balancers never appear in the API.

## Repository and pipeline

![Scaffolding](docs/scaffolding.png)

*The service template. It needs a Database that the team already has. The new service starts on the platform's signed reference app and moves to its own image with the deploy template.*

The template (ADR-0024) does this in one run.

1. Creates `idp-platform-apps/<team>.<name>`, a public repository in a dedicated GitHub organization, with branch protection, two required checks, CODEOWNERS from the team's members and secret scanning push protection.
2. Pushes a skeleton whose CI calls the shared guardrails workflow pinned by commit SHA, and tests against PostgreSQL 17. On `main` it builds `linux/amd64` and `linux/arm64`, publishes to ECR Public through GitHub OIDC, gates that digest, makes an SBOM, and signs and attests it with cosign.
3. Opens a pull request on this repository with the `WebService` claim and its catalog Component, which links back to the repository.

## Identity

![Identity](docs/identity.png)

*Who trusts whom. The providers and the release checkers use tokens signed by the cluster's own issuer. CI and the session check use GitHub OIDC. Each app gets its own cloud identity.*

There is no long-lived cloud credential anywhere in the platform.

- **Crossplane providers and release checkers.** K3s is its own OIDC issuer. Discovery and JWKS sit in a private S3 bucket behind CloudFront. AWS IAM, Azure user-assigned identities and a GCP Workload Identity pool trust that one issuer (ADR-0001, ADR-0011).
- **Apps.** Each service reads only its own secret with its own identity.
- **GitHub.** Backstage uses two GitHub Apps with one-hour installation tokens, one that reaches only this repository and one that reaches only the organization for new services. The copilot has its own App. Its rights would be enough to merge, and the rule on `main` that requires a code owner's approval is what stops it, because its own review does not count as that approval. The live abuse test (B9) passed on 2026-12-26 on its rerun, after a failed first run. The Apps' private keys are stored secrets, loaded by hand and never in git.
- **CI.** Service repositories assume `idp-ci-publish` through GitHub OIDC, bound to the organization's numeric ID and `main` only. The role can push and tag images under `idp-platform-apps/*` and cannot delete anything.
- **Sign-in.** GitHub OAuth, and only users who exist as catalog `User` entities can sign in.

## Policy and compliance

Admission control is thirteen Kyverno ValidatingPolicies and one ImageValidatingPolicy (ADR-0023, ADR-0025). Each ValidatingPolicy names its SOC 2 Common Criteria, most also name a CIS control (three do not), and CI tests them. They cover required tags and team namespaces, the team's cloud, open cost centers, claim metadata, cost allocation tags, no public databases, encryption at rest and in transit, size and Composition restrictions, the image registry, GitOps-only writes, least-privilege RoleBindings, and `visibility: internal` on AWS while the internal ALB is off. Some of them also check the resources that Compositions compose. Only images signed by the platform's own pipelines are admitted. This is control enforcement, not certification (ADR-0005).

## Decisions

Every decision, and every place where the abstraction leaks, is in [DECISIONS.md](DECISIONS.md) (the status API's record is [status-api/ADR-0031.md](status-api/ADR-0031.md)).

| Decision | Why | Price |
|---|---|---|
| One API, a separate Composition per cloud (ADR-0009) | The clouds do not swap one to one, and the difference belongs in the platform and not in the form | Every feature is built and proven three times |
| The cloud comes from the team (ADR-0012) | A form field would let a team leave its approved cloud | A team cannot try another cloud by itself |
| Pull requests only, also for the copilot | One place for checks, approval and history | Minutes of CI before each change |
| Ready means that the cloud confirms it (ADR-0030) | A tool that accepted a change has not released it | A release checker where the provider does not say |
| Admission fails closed (ADR-0025) | An unsigned image must not get in because a registry is down | A claim on an image not verified in the last hour is refused while the registry cannot be reached |
| The control plane is K3s on one private EC2 instance, reached only through SSM (ADR-0027) | It has no public address, and a stopped instance costs little | Nothing reconciles between sessions |
| Networking is bootstrap, not per claim (ADR-0008, ADR-0014) | No claim gets its own VPC or NAT gateway | The parts that bill by the hour are applied for a session and destroyed after |

## What broke

- **Azure said released and nothing ran.** On 2026-12-24 a broken release read Released on a revision that never became ready, because Azure reports an update as succeeded once it accepts it. A read-only checker now reads the ready revision. On 2026-12-25 the claim never read Released and turned to `RolloutFailed` after 638 seconds.
- **A password rotation that rotated nothing.** On 2026-12-21 the status on AWS showed the new generation with no new secret version, because the field was write only. Each generation now has its own secret version (ADR-0029).
- **A provider that fought the rollback.** ECS went back to the last good version and the provider applied the broken one again. A failed release is now applied once (ADR-0022).
- **A policy that was enforced and left no proof.** On 2026-12-26 GCP B1 failed with no PolicyReport for a secret whose kind arrived after the reports controller had started. The provider targets now restart it. That ran live later the same day, and GCP B1 passed with a report for every resource a policy covers.
- **A first create that stays failed.** On Azure a Container App whose first create fails cannot be read by its provider, so it is neither retried nor deleted. It is a known gap in release 1, with steps in the [runbook](docs/runbooks/webservice.md) (ADR-0032). It happened again on 2026-12-26, after a warm-up pull of the registry cache reported success and had fetched nothing, because the machine already held the layers. The runbook now says to check that the cache lists the image.
- **Earlier leaks, each with its cause in DECISIONS.md.** A refused update left the old state live while reading Ready, so Compositions now fail closed. A new image never reached AWS because a task definition revision cannot be edited. Cross-resource references broke on AWS and are now ARNs read from the observed resource.

## Known gaps

- The control plane runs only during a session, and Backstage is reachable only through a port-forward over the SSM tunnel.
- The Status tab's cause for a failed release was seen on the cluster on 2026-12-26, on AWS. So were its new wording during a rollout and the signals after a failure. The changed scorecard detail after a failure is tested offline and has not been confirmed live. After a failed release the Infrastructure and Database signals read unknown, and the scorecard's health check is about the release that still serves.
- In Safari the label column of the Status tab was too narrow next to long texts on 2026-12-26. The fix was seen in Safari later the same day, on the page of an Azure service.
- Scenario R4, Backstage in Safari, has not been run. The portal did render in Safari in the sessions of 2026-12-25 and 2026-12-26.
- Connection Secrets are plaintext Kubernetes Secrets. External Secrets is the deferred production path (ADR-0002).
- Policies for an `xcluster` type wait for that type.

## What it would need at production scale

- More than one control plane instance. While the only one is down, no change is applied. Whether running services stay up through that is a release 2 test.
- A restore with live apps and databases, which is not tested.
- Rotation without failed requests, for example by keeping the old password valid until the new revision serves.
- Upgrades through a canary Composition. No running component has been upgraded.

## Repository layout

```
bootstrap/        Terraform per cloud (aws/, azure/, gcp/), the K3s VM and add-ons (k3s/)
crossplane/       xrds/, compositions/ (one per type per cloud), providers/, environment/
argocd/           app of apps, AppProjects (platform, teams), per-team Applications
policies/         Kyverno policies and their tests
platform/         the release checkers for AWS and Azure
status-api/       the read-only API behind the Status tab
backstage/        app/ (the platform's Backstage), templates/, catalog/
claims/<team>/    claims written by the templates, synced by Argo CD
contracts/        JSON schemas for status, claim validation and reports
scenarios/        the scenario runner
scripts/          claim validator, pairing check, orphan check, results builder
diagram.py        renders the diagrams in docs/
```

## Running it

Bootstrap is Terraform, one root at a time with a saved plan, and every root has a destroy path. The control plane is driven from `bootstrap/k3s/Makefile`.

```
# after a saved-plan apply of bootstrap/aws/egress
make cp-start
make cp-tunnel    # leave it running in its own terminal
make k3s crossplane-install functions
make kyverno-install
make argocd-install argocd-root
make backstage-build backstage-image backstage-github-apps backstage-oauth backstage-install
make status-api-build status-api-image status-api-install
make aws-provider
```

[docs/runbooks/platform.md](docs/runbooks/platform.md) has the full order and the steps for recovery, rotation, upgrades and teardown, each with what was really run. Three rules matter most. Apply only a saved plan that somebody read. Never stop the control plane while a managed resource exists (`make cp-stop` refuses). Destroy `bootstrap/aws/egress` only after the stop. Providers are installed per cloud, and a replaced instance is restored from a snapshot with the same OIDC issuer, so no cloud trust changes (ADR-0028).

Between sessions about $4 a month stays, for the stopped instance's disk, its key and buckets, and the Azure private DNS zone.

## Credits

Icons come from the AWS, Azure and GCP architecture icons through the [diagrams](https://diagrams.mingrammer.com) library. Crossplane, Kyverno and Backstage are from the [CNCF artwork](https://github.com/cncf/artwork) repository, and Artifact Registry is from the Google Cloud icon set.
