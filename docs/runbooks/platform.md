# Runbook for the platform

For the platform operator. A team's own service is in [webservice.md](webservice.md).

Every `make` target is in `bootstrap/k3s` and is run there. Each section ends with what was really run and what was not. A step that never ran live is a plan and not a proven procedure, so take a snapshot first and stop at the first surprise.

Three rules hold everywhere.

- Terraform is applied from a saved plan that somebody read. Run `terraform plan -out=plan.tfplan`, read it, then `terraform apply plan.tfplan`. Afterwards a second plan is empty.
- Never stop the control plane while a managed resource exists. The cloud resource keeps running and billing, and nothing looks after it. `make cp-stop` refuses, and that refusal is right.
- One control plane at a time. Two with the same identity would both change the same cloud resources.

## Start and end a session

The control plane runs only during a session, because the NAT gateway and the instance are billed by the hour.

1. Log in to the clouds this session uses, and check the account, subscription and project before the first command.
2. Apply `bootstrap/aws/egress`. The instance reaches AWS only through this NAT gateway.
3. `make cp-start`. It waits until the gateway really forwards traffic and the instance is online.
4. `make cp-tunnel` in its own terminal, and leave it open. If an older tunnel still holds port 6443, the new one gets no port and every read times out. Close the old one first.
5. `make verify`, then ask Argo CD for the newest main. After a boot it can still show an old revision.

        kubectl -n argocd annotate application --all argocd.argoproj.io/refresh=hard --overwrite

6. `make cp-memory`. Load one cloud's providers at a time. Add the next cloud under 70 percent, and start nothing new above 80. A provider load can pass that line for a short time. On 2026-12-26 loading the AWS providers took the node to 84 percent for about two minutes, then it fell to 70 by itself and no pod restarted. Wait for it to fall before the next step.
7. Before the first deploy on a cloud, install what it needs, in this order.

| Cloud | Terraform root for the session | Then |
|---|---|---|
| AWS | `bootstrap/aws/ingress` | `make aws-provider DATABASE=1`, `make aws-ingress` |
| Azure | `bootstrap/azure/apps`, about 12 minutes | `make azure-provider DATABASE=1`, `make azure-apps` |
| GCP | none, `bootstrap/gcp/web` stands | `make gcp-provider DATABASE=1` |

On Azure, warm the registry cache before the first claim, because ECR Public limits anonymous pulls and a first create that fails there does not recover ([webservice.md](webservice.md)). Do it after `make azure-apps`, from the repository root, for the reference app and for every team image after its build. `<image>` is the image without `public.ecr.aws/`, digest included. Repeat the pull until it works. A successful pull does not prove that the cache holds the image. Docker fetches nothing for layers it already has, so check afterwards that `az acr repository list -n "${registry%%.*}"` names the repository. If it does not, remove the local copy and pull again.

        registry=$(terraform -chdir=bootstrap/azure/apps output -raw cache_registry)
        az acr login -n "${registry%%.*}"
        docker pull --platform linux/amd64 "$registry/ecr-public/<image>"

On GCP the Artifact Registry remote repository was warmed the same way on 2026-12-26, with its own address.

Every provider target ends with a restart of Kyverno's reports controller. It looks up the kinds of a policy only when it starts, so a kind that a provider brings later would be enforced and have no PolicyReport. If a report is missing all the same, restart it and look again after a minute.

        kubectl -n kyverno rollout restart deployment/kyverno-reports-controller
        kubectl -n <team> get policyreports

`make aws-ingress` and `make azure-apps` also start the release checkers and wait for a fresh reading. Without one, every release on that cloud reads Unknown. A new role can take some minutes, so run the target again.

To end a session, go to [Tear down](#tear-down).

Run live. Sessions on 2026-12-09, 12-15, 12-21, 12-23, 12-24, 12-25 and 12-26. The restart by hand was run on 2026-12-26 on GCP, and the missing report came within a minute. The restart inside the provider targets ran live on 2026-12-26, on GCP and on AWS.

### While scenarios run

- Keep the computer on the charger with the lid open and `caffeinate` running. The runner's polls and clock come from it. Docker has to run for B6.
- Do not run other Docker-heavy checks, such as the Composition renders, while a run polls.
- Log in to AWS right before the start. The session ran out after about 5 hours before. Test the login with a Terraform plan, because `aws sts` can answer from a cached credential after it ran out.
- Never run two of deploy, broken release, rollback, rotation and B7 at once, on any cloud. While B7 runs, every change of a WebService is refused. B5, B6 and B9 merge nothing and do not call the app.
- Pull requests to main cannot be prepared side by side. Main wants an up to date branch, so each merge makes the next one run its checks again.
- Read the pull request of a new service before its merge. The runner does not check the image or the visibility there.
- On GCP, use a database name that was not deleted in the last week. Cloud SQL can hold a deleted name for about that long.
- Wait until a new database is listed in the catalog before the Service template asks for it.

## Bootstrap from nothing

This is for a new account or a lost platform with no snapshot. With a snapshot, go to [Recover](#recover) instead, because a new cluster has a new signing key and every cloud has to learn it.

1. Apply the standing roots in this order. Each one reads the state of those before it.

| Step | Roots |
|---|---|
| Budgets that need nothing else | `aws/budget` |
| Issuer, without its documents | `aws/oidc-issuer` with `-var publish_discovery_docs=false` |
| AWS | `aws/network`, `aws/crossplane-auth`, `aws/ci-publish`, `aws/control-plane` |
| Azure | `azure/network`, `azure/crossplane-auth`, `azure/budget` |
| GCP | `gcp/project`, `gcp/network`, `gcp/crossplane-auth`, `gcp/web`, `gcp/budget` |

   `aws/ci-publish` needs the GitHub OIDC provider in the account, which is not made here. Its README says which.
2. Start the session as above, with `make ansible-deps` once on this computer. Skip its steps 5 to 7, because there is no cluster yet.
3. `make k3s`. It also copies the kubeconfig here and uploads the identity backup.
4. `make discovery-docs`, then a plain apply of `bootstrap/aws/oidc-issuer`. Until the published keys are those of this cluster, no cloud accepts its tokens.
5. `make crossplane-install functions`.
6. `make kyverno-install`, before Argo CD, so that no claim arrives while nothing judges it.
7. `make argocd-install argocd-root`. Argo CD then brings the regions, the XRDs, the Compositions, the policies and the teams from main.
8. `make backstage-build backstage-image backstage-github-apps backstage-oauth backstage-install`. The GitHub Apps and the OAuth app are made once per organization, and their files are listed in the Makefile.
9. `make ci-publish`, so that service repositories can push images.
10. `make status-api-build status-api-image status-api-install`, after the team namespaces and Backstage are there.
11. Prove each cloud with one resource, then remove it. `make aws-verify aws-verify-delete`, and the same for `azure` and `gcp`.

Check that every policy of `policies/` is there and ready before the first claim. A missing policy refuses nothing.

        kubectl get validatingpolicies,imagevalidatingpolicies

Partly run live. The steps ran one by one while the platform was built, and steps 2 to 4 on the EC2 instance on 2026-12-09. The whole list was never run in one go in an empty account, and the status API was first installed on the real control plane on 2026-12-25. The live bring-ups installed Argo CD before Kyverno. Kyverno comes first here on purpose, and that order was not run yet.

## Recover

First find out what is lost. The answer decides the procedure.

| What happened | Do |
|---|---|
| The tunnel is dead, the instance runs | Close every old tunnel, then `make cp-tunnel` |
| The API server does not answer, the instance runs | Read `make cp-memory` as soon as it answers. On 2026-12-23 k3s restarted by itself at 88 percent memory. Pause an idle cloud, see below |
| The instance is not online after `make cp-start` | It booted before the NAT gateway forwarded. Reboot it with `aws ec2 reboot-instances` |
| `make backstage-install` stops on a conflict over a ConfigMap | Something else, such as `kubectl replace`, wrote it last. Compare it with the chart's version first. If nothing in it has to be kept, run the target's helm command once with `--force-conflicts`, then restart Backstage |
| Backstage or the status API shows ErrImageNeverPull | `make backstage-image` or `make status-api-image`. An etcd snapshot holds no images |
| The instance or its disk is lost | Restore onto a new instance |
| The instance and every snapshot are lost | [Bootstrap from nothing](#bootstrap-from-nothing), then adopt the databases again |

**Pause an idle cloud.** Set its provider deployments to 0 replicas in their DeploymentRuntimeConfig. Crossplane reverts a plain `kubectl scale`. Do it only for a cloud with no managed resource. Undo it before `make cp-stop`, because the stop guard has to list every managed kind.

**Restore onto a new instance.** Run one command at a time.

1. If the old control plane still answers, `make cp-restore-record`. It saves the hash of the keys and the cloud names of all managed resources on this computer, never in Git. Then `make cp-handover CONFIRM=handover`, which takes a snapshot and stops the instance.
2. If it does not answer, stop the old instance with `aws ec2 stop-instances` and wait until it is stopped. Without a record, `make cp-restore-check` cannot compare anything. Compare the managed resources with the clouds by hand before step 6.
3. In `bootstrap/aws/control-plane`, plan with the old and the new generation listed and the new one active. The plan adds one instance and destroys nothing. If it destroys something, stop.

        terraform plan -var 'instance_generations=["b","c"]' -var active_generation=c -out=plan.tfplan

4. `make cp-start`, then `make cp-restore`. It takes the newest snapshot, or the one named with `SNAPSHOT=`. Snapshots are taken every two hours, so changes since the last one are missing. Argo CD brings back what is in Git.
5. Close the old tunnel, `make cp-tunnel`, then `make cp-restore-check`. Crossplane is still at zero here and has changed nothing.
6. Only when the check passes, `make cp-restore-release`. A resource that lost its cloud name would be created a second time, and this is the step that would do it. Its last part expects one verify resource per cloud, so with other resources that part fails even when the restore is good.
7. `make backstage-image` and `make status-api-image`, about 15 minutes for the first.
8. Keep the old instance stopped until everything is confirmed. It is the way back. Then make the new generation the only one, in the defaults of `variables.tf`, and apply.

**Adopt databases again after a rebuild without a snapshot.** On AWS, `make rds-readopt NS=<team> NAME=<database>` once the claim is back. It finds the running RDS instance and its secret, and pushes the new password. On Azure and GCP the names are fixed, so the provider should find the existing database by itself.

Run live. The restore on 2026-12-09, on a platform with one verify resource per cloud and with a record (ADR-0028). `make rds-readopt` on 2026-10-01, before it handled secrets. Never run are a restore with live apps and databases, a restore after a sudden loss without a record, and adoption by name on Azure and GCP. They belong to release 2 (ADR-0026).

## Rotate

| What | How | Effect |
|---|---|---|
| A database password | A pull request that raises `credentialGeneration` by one in the Database claim | The services restart on the new password. AWS had about 69 seconds of failed requests in the run of 2026-12-23 and no failed poll on 2026-12-26, and Azure 63 seconds in one of two. Expect that there can be failed requests |
| A GitHub App key, for Backstage or the copilot | Make a second key in the App's settings, replace the file in `~/.config/idp-platform`, mode 600, then load it and delete the old key. For Backstage, `make backstage-github-apps`, then restart it | None if the old key is deleted last |
| The GitHub sign-in secret | A second client secret in the OAuth app, replace the file, `make backstage-oauth`, then restart Backstage | None if the old secret is deleted last |
| Status API tokens | Nothing. They live 10 minutes and are asked for each time | |
| Cloud credentials of the providers | Nothing. They are short tokens from the cluster's own issuer, and no key is stored | |
| The K3s certificates | K3s renews its own certificates when it starts close to their end. Then `make k3s` copies a fresh kubeconfig | |
| The signing key of the cluster | No procedure. See below | Every cloud stops accepting the cluster until the new key is published |

GitHub has no API for a new App key or client secret, so those two are made in the browser.

Restart Backstage after its Secrets changed.

        kubectl -n backstage rollout restart deployment/backstage

After a database rotation, check that `status.credentialGeneration` of the Database shows the new number and the service is Ready. The scenario runner does the whole test, the refused old password included, with `node scenarios/run.mjs B8 --cloud <cloud>`.

The signing key of the service accounts is what all three clouds trust. If it leaked, treat it as a breach. First stop trusting the issuer, by removing its published documents or the trust in each `crossplane-auth` root. Then bootstrap a new cluster, publish its keys with `make discovery-docs` and an apply of `bootstrap/aws/oidc-issuer`, and adopt the databases again. The stored snapshots and the identity backup hold the old key, so do not restore from them.

Run live. Database rotation on all three clouds, on 2026-12-23 and 2026-12-24, and on Azure again on 2026-12-26. Never run are a rotation of a GitHub App key or of the sign-in secret, and everything about the signing key.

## Upgrade

One component per pull request, and one pull request at a time. Do it with no managed resource on the platform, because an upgrade with live apps is release 2 (ADR-0026, R3).

| Component | Pinned in | Apply with |
|---|---|---|
| K3s | `bootstrap/k3s/ansible/vars/k3s.yml` | `make k3s-check`, then `make k3s` |
| Crossplane | `CROSSPLANE_VERSION` in the Makefile. CI reads it from there | `make crossplane-install` |
| Providers | `crossplane/providers/<cloud>`, every file of the cloud together | `make <cloud>-provider` |
| Functions | `crossplane/functions/functions.yaml` | `make functions` |
| Kyverno | `KYVERNO_CHART_VERSION` in the Makefile, and the Kyverno CLI in CI, which must be the same version | `make kyverno-install` |
| Argo CD | `ARGOCD_CHART_VERSION` in the Makefile | `make argocd-install` |
| Backstage | `backstage/app`, and `BACKSTAGE_CHART_VERSION` in the Makefile | `make backstage-build backstage-image backstage-install` |

1. Read the release notes between the two versions. For K3s, go one minor version at a time.
2. Open the pull request. CI renders every Composition, checks it against the new provider schemas and runs every policy test.
3. Take a snapshot, `make cp-snapshot SNAPSHOT_NAME=before-<component>`.
4. Apply it, then check that everything is healthy.

        kubectl get providers.pkg.crossplane.io,functions.pkg.crossplane.io
        kubectl -n argocd get applications
        kubectl get validatingpolicies,imagevalidatingpolicies

5. For Crossplane, a provider or a function, run the verify target of each cloud, and then one database and one service through a claim before calling it done. CI checks schemas and cannot see what a provider does with a value.
6. For Kyverno, run the scenarios B6 and B7. The fail-closed answer comes from Kyverno's own code and not from a policy.

To go back, revert the pull request and apply again. A new provider can have stored objects in a new version, so if the old one does not get healthy, restore the snapshot onto a new instance.

Kyverno 1.19 supports Kubernetes up to 1.35, and the platform runs 1.36. It was proven here by its own tests and by live refusals, so look at this first when either is upgraded.

Never run live. The versions were chosen when the platform was built, and no running component has been upgraded since. Only Backstage was installed again over a running one, with a new startup probe before the session of 2026-12-23.

## Tear down

The order matters. Crossplane has to run until the clouds have deleted everything it made.

1. Retire the services first and the databases second, each with a reviewed pull request that deletes the claim and its catalog entry. The scenario runner does this with `node scenarios/run.mjs B10 --cloud <cloud>`, which prints the plan. A live run needs `--live` and its permission flags, and `--accept` for each earlier scenario that is inconclusive ([scenarios/README.md](../../scenarios/README.md)). Check `deletionPolicy` in each Database before. `Delete` loses the data with no final snapshot. `Retain`, the default, leaves the server running and billed.
2. Argo CD does not delete the last claims of a team by itself. Run the one sync with prune that [webservice.md](webservice.md) describes.
3. Wait until nothing is left. Do not remove a finalizer to get there.

        kubectl get managed -A

4. List what Crossplane leaves behind on purpose, and decide about each.
   - Databases with `Retain`, and their secrets.
   - Backups of deleted databases, and on Azure the deleted vault secrets that wait to be purged.
   - The repositories and images of retired services. `scripts/check-scaffolded-repos.sh` lists them. Remove one with `gh repo delete idp-platform-apps/<team>.<name>` and `make ecr-public-clean SERVICE=<team>.<name>`.
   - After a B10 by the runner, remove the repository and its images as above, then run `node scenarios/run.mjs finish <recording directory>`. `gh` has to be logged in as it was before the removal. **Do this before step 5**, because `finish` reads the cluster and step 5 removes provider kinds that it lists. On 2026-12-26 it ran after the stop and was inconclusive. It passed when it was run again with the cluster up.
5. Remove the shared runtime of each cloud that was used.

| Cloud | First | Then destroy |
|---|---|---|
| AWS | `make aws-database-remove`, `make aws-ingress-clean` | `bootstrap/aws/ingress` |
| Azure | `make azure-database-remove`, `make azure-apps-clean` | `bootstrap/azure/apps` |
| GCP | `make gcp-database-remove` | nothing |

   `make aws-ingress-clean` comes before the destroy, or the cached images outlive it and stay billed.
6. Undo every paused provider, one cloud at a time, and wait for its pods. Then `make cp-stop`. If it says that it cannot list the managed resources, the removed kinds are still settling. Wait a minute and run it again. It saves a snapshot and stops the instance.
7. Destroy `bootstrap/aws/egress`. Not earlier, because the instance needs it for the snapshot.
8. Ask the clouds themselves, not Terraform. All have to be empty except the standing GCP range named below. Look at the errors too, because a command that failed looks like an empty list.

        aws ec2 describe-nat-gateways --region us-east-1 --filter Name=tag:Project,Values=idp-platform Name=state,Values=available,pending --query 'NatGateways[].NatGatewayId'
        aws rds describe-db-instances --region us-east-1 --query 'DBInstances[?starts_with(DBInstanceIdentifier, `idp-`)].DBInstanceIdentifier'
        aws elbv2 describe-load-balancers --region us-east-1 --query 'LoadBalancers[].LoadBalancerName'
        aws ec2 describe-vpc-endpoints --region us-east-1 --filters Name=vpc-endpoint-type,Values=Interface --query 'VpcEndpoints[].ServiceName'
        az containerapp list --query '[].name' -o tsv
        az postgres flexible-server list --query '[].name' -o tsv
        gcloud run services list --project <project> --format 'value(metadata.name)'
        gcloud sql instances list --project <project> --format 'value(name)'
        gcloud compute addresses list --project <project>

   The last list is never empty. The range whose name ends in `-psa` belongs to `bootstrap/gcp/network`, stays, and must not be deleted. The list can also show an internal address that Cloud Run made itself. One was still reserved after the GCP session of 2026-12-26, and Google had released it by itself later that day.

What stays costs about $4 a month. It is the stopped instance's disk, its key and buckets, and the private DNS zone in Azure, beside the networks, vault and identities that cost nothing. The workflow `session-ttl.yml` looks every hour for a session that was forgotten.

To remove the platform for good, destroy the standing roots in the reverse order of the bootstrap. The snapshots and the identity backup go with `aws/control-plane`, and after that nothing can be restored.

Run live. Steps 1 to 8 on 2026-12-15, 12-21, 12-23, 12-24 and 12-26, with the clouds each session used. The Azure environment can take 25 minutes to go. The teardown of the AWS and GCP session on 2026-12-26 took 8 minutes, and no reserved Cloud Run address was left at the end. Removing the platform for good was never run.
