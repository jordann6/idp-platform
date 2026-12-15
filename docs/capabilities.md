# Capability inventory

Baseline for v2, taken 2026-12-09 on a clean checkout of main (8328da7). Each capability carries one status.

- **Implemented.** The code is in the repository, but nothing has shown it working.
- **Previously shown.** A live run proved it before this baseline. The ADR and pull requests named hold the evidence. Nothing has rerun it since.
- **Newly verified.** Checked again on 2026-12-09, offline or by read-only calls, with no cloud spend.
- **Not built.** Named in the design or the v2 plan, with no code yet.
- **Broken.** Worked before and does not work now.

Each capability's acceptance scenario is in acceptance.md, and a status moves to Newly verified only when that scenario passes.

The repository was deleted and recreated on 2026-10-07 to remove pull request refs that pointed at pre-rewrite history (ADR-0018). Every live proof below ran on the old repository. The pull request numbers refer to that repository and no longer resolve on GitHub.

## Platform API and Compositions

| Capability | Where | Status | Evidence |
|---|---|---|---|
| Database XRD with one Composition per cloud (RDS, Cloud SQL, Flexible Server) | crossplane/xrds/xdatabase.yaml, compositions/xdatabase-*.yaml | Previously shown | ADR-0016, ADR-0020, ADR-0021 (2026-09-30), GitOps PRs #7 and #13 |
| Database providers installable from the repository on AWS and Azure | crossplane/providers/{aws,azure}/database.yaml and mrap-database.yaml, make <cloud>-provider DATABASE=1, make <cloud>-database-remove | Newly verified offline | Restored 2026-12-09 from the Phase 3 and Phase 1 manifests, at the family versions bootstrap installs (ADR-0010 amendment). make -n shows the switch off by default and on with DATABASE=1. Not yet installed live from these files |
| Six-key connection Secret, with readiness waiting for it | xdatabase Compositions | Previously shown | ADR-0016 on all three clouds |
| WebService XRD with one Composition per cloud (ECS Fargate, Cloud Run, Container Apps) | crossplane/xrds/xwebservice.yaml, compositions/xwebservice-*.yaml | Previously shown | ADR-0022, GitOps PRs #26, #34, #40 |
| Image and size changes roll out, and the XR is not Ready until the runtime is on the change | xwebservice-aws (task definition hash), GCP and Azure revisions | Previously shown | ADR-0022, PRs #82 to #87 (AWS, four changes), #68 and #71 |
| Deleting a claim through git removes every cloud resource without manual steps | all Compositions, Argo prune sync | Previously shown | ADR-0022 PRs #88 to #91, ADR-0024 build step 5 |
| Fail closed when AWS cannot honor `visibility: internal` | xwebservice-aws | Implemented | Offline render only (ADR-0022). The live check was dropped on 2026-10-02 |
| Scale to zero on GCP and Azure | xwebservice-gcp, xwebservice-azure | Previously shown | ADR-0022, Cloud Monitoring and replica count |
| Platform region map | crossplane/environment/platform-regions.yaml | Previously shown | ADR-0003 |
| Re-adoption after a control plane rebuild, as a lookup on RDS | make rds-readopt | Previously shown | ADR-0017 (2026-10-01) |
| Re-adoption after a rebuild, automatic by name on GCP and Azure | xdatabase-gcp, xdatabase-azure, xwebservice-gcp, xwebservice-azure | Implemented, preconditions verified offline | ADR-0017 reasons from the provider's external-name config. The offline cases now pin every external name these Compositions set (the Cloud SQL instance, database, and user, the Flexible Server and its database, the Cloud Run service, the Container App, and the ECS service), each derived only from the subscription, namespace, and name, and a server name hashed with the XR's UID was caught on 2026-12-09. Not exercised live. The live run must also show the connection Secret's password working, since a rebuilt control plane generates a new one and AWS needed it pushed by hand (ADR-0017) |
| ECS deployment circuit breaker rolling back a failing image | xwebservice-aws | Implemented, configuration verified offline | The steady and image-change cases pin enable and rollback on the composed service, and turning rollback off was caught on 2026-12-09. ADR-0022 lists the rollback itself as not exercised |
| Registry restriction (public.ecr.aws only) | policies/restrict-image-registry.yaml at admission, then each xwebservice Composition with a fatal result | Newly verified offline | Policy added 2026-12-09 to close the gap below; its CLI suite and the three other-registry render cases pass, and removing the policy made all three cases fail. Live admission not yet run |

## Developer workflow

| Capability | Where | Status | Evidence |
|---|---|---|---|
| Database template, a claim and its entity by pull request | backstage/templates/database | Previously shown | ADR-0019, PRs #7, #13, #59 |
| WebService template | backstage/templates/webservice | Previously shown | ADR-0022, PRs #26, #34, #40, #60 |
| Service template that makes a repository, a pipeline, a claim and an entity | backstage/templates/service | Previously shown | ADR-0024 build step 5 on all three clouds |
| Deploy template that promotes a built digest | backstage/templates/deploy | Previously shown | ADR-0024, PRs #68, #71, #74 |
| Rollback through the deploy template with a previous digest | backstage/templates/deploy | Implemented | The design states it (ADR-0024). It has never been run |
| Claim and entity pairing check, twelve fields compared (database added by ADR-0029) | scripts/check-claim-entities.sh | Newly verified | Passes on a clean checkout. Planted failures shown in ADR-0024 build step 4 |
| Orphan check across GitHub, ECR Public and the catalog | scripts/check-scaffolded-repos.sh | Previously shown | ADR-0024, zero in all three after build step 5 |
| The cloud comes from the team, never from a form field | groups.yaml annotation, templates | Previously shown | ADR-0012 as built |
| GitHub sign-in limited to catalog Users | backstage/app, users.yaml | Previously shown | ADR-0019 (refusal and acceptance) |
| Backstage in Safari | backstage/app | Broken | Blank page. Open since 2026-10-02 (ADR-0019) |

## Policy and compliance

| Capability | Where | Status | Evidence |
|---|---|---|---|
| Eleven ValidatingPolicies, each with a control annotation | policies/ | Newly verified | `kyverno test policies/tests` with CLI 1.19.1 gives 42 passed and 0 failed, with restrict-image-registry added on 2026-12-09 (ADR-0023). The other ten were proven live in October |
| Admission denials on claims and RoleBindings | Kyverno on K3s | Previously shown | ADR-0023 live proof |
| Admission and PolicyReports on composed resources | four policies on composed kinds | Previously shown on GCP, and on RDS by CRD-only dry run | ADR-0023. Azure composed kinds have never been admitted live |
| Namespace bound to the team's cloud at admission | none | Not built | Deliberate v1 scope (ADR-0012) |
| Pod security and private endpoint policies for xcluster | none | Not built | Waits for xcluster |
| Detective controls below Crossplane (AWS Config, Azure Policy, SCC) | none | Not built | ADR-0005 design only |
| Image signing and signature admission | none | Not built, design settled | v2 Phase 3. Both unknowns answered offline on 2026-12-09 (ADR-0025). An ImageValidatingPolicy verifies the image named in a WebService claim, and ECR Public stores cosign signatures. Kyverno 1.19.1's subjectExpression is accepted but ignored, so the signer pattern is a fixed regexp |

## Identity

| Capability | Where | Status | Evidence |
|---|---|---|---|
| K3s OIDC issuer federated to AWS, Azure and GCP | bootstrap/aws/oidc-issuer, */crossplane-auth | Previously shown | ADR-0001, ADR-0011 |
| GCP service account key creation denied by org policy | bootstrap/gcp/project | Previously shown | ADR-0001 (2026-10-02) |
| gitops GitHub App, installed on this repository only | GitHub | Newly verified | The installation was removed with the old repository on 2026-10-07 and reinstalled on 2026-12-09 (installation 190938337, selected repositories). A short-lived installation token listed exactly jordann6/idp-platform and was revoked (401 after). Not yet exercised by Backstage |
| scaffolder GitHub App, all repositories in idp-platform-apps | GitHub | Newly verified | One installation on idp-platform-apps, repository selection all, not suspended (App JWT, 2026-12-09) |
| `idp-ci-publish` OIDC trust bound to the org ID and main | bootstrap/aws/ci-publish | Newly verified | `iam get-role` on 2026-12-09 returns `repo:idp-platform-apps@337025991/*:ref:refs/heads/main` and audience `sts.amazonaws.com`. A real token was accepted on 2026-10-02 |
| `IDP_CI_PUBLISH_ROLE_ARN` org variable | make ci-publish | Newly verified | Read on 2026-12-09 under a temporary admin:org scope. Visibility all, value equal to the live idp-ci-publish role ARN, unchanged since 2026-10-02 |
| Org code security configuration (push protection on new public repos) | GitHub org | Previously shown | ADR-0024 build step 2 |
| Argo reads this repository | argocd/ | Implemented | Switched to anonymous HTTPS on 2026-12-09, so the deploy key was retired (ADR-0018). Not yet exercised against a cluster |

## Delivery, CI and cost

| Capability | Where | Status | Evidence |
|---|---|---|---|
| Two Argo projects, no prune on platform objects, explicit prune for a team's last claim | argocd/ | Previously shown | ADR-0018 |
| Repository CI: gitleaks, Kyverno tests, pairing check, 15 Terraform roots | .github/workflows/guardrails.yml | Previously shown on the recreated repository | Green on main on 2026-10-07 and 2026-11-21 |
| tf-ci calls pinned to a reviewed platform-guardrails commit | .github/workflows/guardrails.yml | Newly verified | All 15 pinned to v1.12.0 (9061506) with guardrails_ref set to the same SHA on 2026-12-09. Before this the workflow floated on the stale v1 tag and its conftest policies on the default branch. Run locally against all 15 roots, conftest with the v1.12.0 policies passed 36 of 36 on each and Checkov 3.4.3 found 0 failures. The repository's own four actions/checkout steps were pinned to v4.4.0 (11d5960) the same day, so no action reference in the workflow floats. The first CI run on the pin is still to come |
| Offline Composition checks in CI | scripts/check-compositions.sh, tests/render/cases, the compositions job | Newly verified locally | Fourteen cases across both XRDs and all three clouds, including the AWS steady state, an image change, an internal service refused by both admission and the Composition, and an image from another registry refused by both on every cloud, on AWS as an update to the steady service. Each case renders with the real function versions and Crossplane 2.4.2, validates the XR and every composed resource against the XRDs and the CRDs of the providers make installs, checks that every composed type is activated by a policy in crossplane/providers, runs every admission policy, and checks the expected resources, fields, conditions, and URL. Green locally on 2026-12-09 in about 45 seconds. Six regressions planted by hand were each caught: RDS made public, Cloud Run ports turned back into a list (the leak from the first GitOps run), the AWS fail-closed branch removed, the AWS database provider and activation removed (the old bootstrap), the Azure activation alone removed, and the registry policy removed. The first CI run is still to come |
| Offline template checks in CI | scripts/check-templates.sh, tests/templates, the templates job | Newly verified locally | Eleven cases across the four templates and three teams, rendered with nunjitsu 0.6.1 (the scaffolder's engine in Backstage 1.55) against the real catalog. Checks form rules, unresolved expressions, claim and entity pairing, claim schemas, admission policies, and that a deploy changes only the image. Green locally on 2026-12-09. Four planted regressions were each caught: a typo in the team's cloud annotation, an entity annotation drifting from its claim, a region outside the XRD's enum, and a deploy that changed the size |
| Secret scanning and push protection on this repository | GitHub | Newly verified | Enabled on 2026-12-09 and read back. Both were off after the recreate |
| Branch protection on main | GitHub | Newly verified | Enabled on 2026-12-09 after the first green run of PR #1 (96 checks). Requires changes, claim-entities, compositions, policy-tests, secret-scan, and templates on an up-to-date branch, each pinned to GitHub Actions; force pushes and deletion are blocked; admins are not enforced. The per-root Terraform jobs are left out because they run only when their root changes, and a required check that never runs would block unrelated pull requests. This pull request was the first to merge under it |
| Budget per cloud | bootstrap/*/budget | Previously shown | ADR-0004 |
| Stop guard refuses while managed resources exist | make cp-stop (guard-no-managed) | Newly verified | P4 on 2026-12-09 (ADR-0027). With the AWS verify bucket Ready, make cp-stop refused before any snapshot or stop. First shown on the Lima VM (ADR-0010), which was removed on 2026-12-12 |
| Per-session ingress and apps modules with clean targets | bootstrap/aws/ingress, bootstrap/azure/apps | Previously shown | ADR-0022, ADR-0024 |
| Cloud secret store for connection details | none | Not built | Deferred in ADR-0002. v2 Phase 3 composes it per cloud |
| Hosted control plane on one private EC2 instance, SSM only, with a per-session NAT gateway | bootstrap/aws/network, bootstrap/aws/control-plane, bootstrap/aws/egress | Newly verified | First live session on 2026-12-09 (ADR-0027). P1 and P2 passed. AWS, GCP and Azure each accepted the new cluster's tokens (verify resource Ready, then deleted), the instance has no public IP and no inbound rule and was reached only through SSM, and all six Argo applications were Synced and Healthy over anonymous HTTPS. GCP key creation was checked by reading the enforced org policy, not by an attempt. The stop guard passed with zero managed resources, an etcd snapshot reached S3 under the KMS key, and egress was destroyed. A second session the same day passed P3 (GitHub sign-in accepted for a catalog User and refused without one, guest sign-in 404, node at 62% with Backstage) and P4 (stop guard refused with a live bucket, TTL check ran on main). P5 passed on 2026-12-09 (ADR-0028), and the platform now runs on generation b |
| Identity-preserving restore of the control plane onto a new instance | bootstrap/k3s/ansible/restore.yml, bootstrap/k3s/managed-names.sh, make cp-restore-record, cp-handover, cp-restore, cp-restore-check, cp-restore-release, restore-cloud-inventory, instance generations in bootstrap/aws/control-plane | Newly verified | P5 passed live on 2026-12-09 (ADR-0028). Generation a handed over to a new generation b with one verify resource per cloud: issuer document and JWKS hashes unchanged, all three external names unchanged, no CreatedExternalResource event, exactly one verify resource per cloud, all Ready after release. Generation a retired after the pass |
| Session TTL check on the instance and the NAT gateway | .github/workflows/session-ttl.yml, the ttl-check role in bootstrap/aws/control-plane | Newly verified | ADR-0027. Date logic tested under GNU date on 2026-12-09. First real run on main the same day (run 48382000500) took its role through GitHub OIDC, checked instances and NAT gateways, and found nothing past the window. Skips until IDP_TTL_CHECK_ROLE_ARN is set |

## Gaps found while taking the inventory

- **Fixed.** A refused registry change would keep the old image while the XR reads Ready. The XRD accepts any registry and each xwebservice Composition rejects anything other than public.ecr.aws with a fatal result. ADR-0022 (PR #41) showed that a fatal result on an update keeps the composed resources Crossplane already had, while the XR's spec shows the new value, so a running service changed to another registry would have kept the old digest with Ready True and only Synced False. restrict-image-registry (ADR-0023, 2026-12-09) now refuses the change at admission, so it never reaches the XR. Proven offline on all three clouds, the AWS case as an update to the steady service. Live admission is still to come.
- **Fixed.** Bootstrap could not install provider-aws-rds or provider-azure-dbforpostgresql. Phase 4 removed them for VM memory with a note to reinstall from git history, while the crossplane-auth identities still trusted both, so a fresh bootstrap left every Database claim on AWS and Azure without a provider. They are back as opt-in files with a make switch and a guarded removal (ADR-0010 amendment, 2026-12-09). The offline checks now read provider schemas and activation policies from crossplane/providers itself, and fail on a composed kind with no provider or no activation there, which is how this gap could otherwise come back.
- **Open, offline part closed.** Re-adoption by name on GCP and Azure, and the ECS circuit breaker, have never run. What a render can show is now pinned, which is every external name and both circuit breaker flags, so a refactor cannot quietly break either. What only a live run can show remains, which is the provider observing the existing resource, the connection password working after a rebuild, and ECS actually rolling back a release whose tasks fail. The acceptance contract assigns them to B3 (the circuit breaker, release 1) and R2 (re-adoption, release 2 under ADR-0026). If release 2 is deferred, re-adoption by name stays Implemented.
