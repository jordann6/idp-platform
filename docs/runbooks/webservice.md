# Runbook for a web service

Every web service in the catalog links here. Start at its Status tab in Backstage, find the signal that is not ok, and go to the section below that matches its message.

A team fixes its service with a pull request. Commands with kubectl are for the platform operator, with `make cp-tunnel` open in `bootstrap/k3s`. Replace `<team>` and `<name>`.

Unknown and stale never mean that the service is down. They mean that nobody has a current reading. The service can still be answering, so try its address first. An internal service answers only from inside its cloud network.

## It was never created, or a change is not applied

The Service template can stop at "Look up database" with "Entity resource:default/<team>-<database> not found". Backstage has not read the new database entry yet. Nothing was created. Wait until the database is listed in the catalog under the kind Resource, then run the template again. On 2026-12-26 it was still missing 90 seconds after the merge.

The GitOps signal reads failed or progressing, or the infrastructure signal says "The platform could not apply this service".

1. Check that the pull request is merged. Argo CD reads main and nothing else.
2. "The claim in git is not applied yet" usually passes by itself within a few minutes.
3. For "Argo CD could not apply this team's claims", the operator reads the refusal. A policy refusal names the policy and the reason. The fix is a new pull request with the claim corrected.

        kubectl -n argocd get application <team> -o jsonpath='{.status.operationState.message}'

4. For "The platform could not apply this service", the operator reads the Synced condition. A database that does not exist, or is on another cloud, shows here.

        kubectl -n <team> describe webservice <name>

5. "Some of this service's resources are not ready yet" is normal during a first create.
6. While the signature test B7 runs, the cluster refuses every change of a WebService. It takes some minutes.

Do not create or edit the cloud resource by hand. The platform puts back what git says. The one exception is below.

### On Azure the first release failed and stays failed

The platform does not get out of this by itself. The Container App is in state Failed, and the provider cannot read it any more, so it is neither retried nor deleted. Another digest does not help. The one cause seen so far is that ECR Public limited the anonymous pull of the image. This is a known gap in release 1 (ADR-0032).

The claim reads ReleaseReady False with the reason RolloutFailed and this message.

    Azure did not provision this service, and it does not recover by itself. Another digest does not help, see docs/runbooks/webservice.md. Azure: <reason>

If the message starts with this instead, an earlier release may still serve. Do not delete the app and do not go on below. Ask the platform team.

    Azure does not let the provider read this service, so nothing is retried and another digest does not arrive.

It appears when the provider or the readiness checker knows any revision of the app, which can also be the failed first one. The platform team then decides with step 1.

Both texts come with a change to the Azure Composition. The first, "Azure did not provision this service", was seen on a claim on 2026-12-26. The second has not run live. The Status tab shows its own text for each of the two messages. Neither text has been seen on the tab live.

1. See the state, and check that nothing serves. Run both reads and save both outputs. These queries have not been run on an app whose first create failed, and what Azure returns there is not known.

        az containerapp show -n idp-<team>-<name> -g rg-idp-platform-us-east-apps --query '{state:properties.provisioningState,fieldPresent:contains(keys(properties),`latestReadyRevisionName`),readyRevision:properties.latestReadyRevisionName}' -o json
        az containerapp revision list -n idp-<team>-<name> -g rg-idp-platform-us-east-apps --all --query '[].{name:name,created:properties.createdTime,active:properties.active,provisioning:properties.provisioningState,health:properties.healthState,running:properties.runningState,replicas:properties.replicas,traffic:properties.trafficWeight}' -o json
        kubectl -n <team> describe containerapp.containerapp.azure.m.upbound.io

   Go on only when `state` is Failed and the revision list succeeds and shows no revision, or exactly one whose `provisioning` is Failed and whose `health` is not Healthy. Do not delete when there is more than one revision, when any revision is Provisioned or Healthy, or when a command fails.

   An empty `readyRevision` with `fieldPresent` false says nothing. If `readyRevision` names a revision, the list decides, because it may be the failed one. Traffic and replicas do not decide, because a failed first revision can hold all the traffic and a healthy idle app has no replicas.

   Also check in git that the claim never had an earlier release.

        git log --oneline -- claims/<team>/<name>.webservice.yaml

   When in doubt, stop and ask.

2. If the pull was limited, pull the image once through the registry cache, and repeat until it works. Then check that `az acr repository list -n "${registry%%.*}"` names the repository, because Docker fetches nothing for layers it already has. `<image>` is the image of the claim without `public.ecr.aws/`, digest included. Run this from the repository root.

        registry=$(terraform -chdir=bootstrap/azure/apps output -raw cache_registry)
        az acr login -n "${registry%%.*}"
        docker pull --platform linux/amd64 "$registry/ecr-public/<image>"

3. Retire the claim with a reviewed pull request. If it is the team's last claim, the prune below is needed.
4. If the removal hangs on `ResourceNotProvisioned`, check step 1 again, right before the delete. Check the name. Then the operator deletes the failed app by hand.

        az containerapp delete -n idp-<team>-<name> -g rg-idp-platform-us-east-apps

5. When the claim is gone, bring it back with a second pull request.

The delete by hand was run live once, on 2026-12-25 (ADR-0029). The checks in step 1 were not part of that run.

## The new release does not become ready

This section is for a service that has been released before. For a first release on Azure that failed, see the section above.

The release reads failed. The text under it says what the platform knows about the cause, and it begins in one of these ways. None of them quotes the cloud's own message.

| The text begins | What to do |
|---|---|
| "The new release did not pass its startup health check." | Follow the steps below. Read the logs first. |
| "The new release's tasks did not start and stay healthy." | Follow the steps below. Read the logs first. |
| "The new release was not ready within the time limit." | Follow the steps below. Read the logs first. |
| "The new release did not become ready." | Read the claim's ReleaseReady message, then follow the steps below. |
| "The runtime could not read a secret that the new release needs." | Ask the platform team to check that access. The platform may retry by itself. |
| "Azure does not let the platform read this service" | Nothing is retried and another digest does not arrive. An earlier release may still serve. Do not delete anything, ask the platform team. |
| "Azure did not provision this service" | Another digest does not help. Ask the platform team, who follows the section on the failed first create on Azure. |

A failed database migration, a wrong health path and a wrong port all look like a failed health check. The claim has the full text:

        kubectl -n <team> get webservice <name> -o jsonpath='{.status.conditions[?(@.type=="ReleaseReady")].message}'

After a failed release, Infrastructure and an unbound Database read unknown. That does not say that anything else is wrong, or that it is fine, so start with the release.

The steps below are for a release that another digest or another value in the claim can fix. They are not for the last three texts of the table.

1. Check the App health signal. "The last revision confirmed ready is not the requested release" means that the earlier release is the one last confirmed ready. In the platform's failed release tests the earlier release kept serving on all three clouds.
2. Read the service's logs in its cloud. The status page never shows log text, because it can hold a secret.
3. Go back to the last good digest. For a service made with the Service template, run the Deploy template with that digest. For one made with the WebService template, open a pull request that sets `image` in the claim. Rollback goes through review like every other change.
4. The Deploy template changes the image and keeps every other value. When the bad change was the port, the health path or the size, open a pull request that puts that value back, in the claim and in its catalog entity.
5. Do not start a rollback while a deploy, a broken release, a rotation or the B7 test is running on any cloud. B7 also blocks every change of a WebService while it runs.
6. A rollback changes the image and not the data. A migration that already ran stays, so the earlier release has to work on the new schema.

A release that keeps reading "rolling out", or accepted and not confirmed ready, is not deployed. Wait for ready or go back.

## The database is not bound

The Database signal says one of these.

- "Not confirmed yet that the running service uses its database's current credentials. A rollout or a credential change may still be in progress, or the database is not ready yet. This is not a check of the database itself." This is normal for a few minutes after a create, a rollout or a password rotation.
- "The release failed, so nothing confirms that the running service uses its database's current credentials. This is not a check of the database itself." Fix the release first, see the section above.
- "Nothing confirms right now which database credentials the running service uses. This is not a check of the database itself." There is no current reading of the release. Look at the release state and its text first.

1. For the first text, wait a few minutes.
2. If it stays, check that the database exists in the same team and is ready itself.

        kubectl -n <team> get database,webservice
        kubectl -n <team> get webservice <name> -o jsonpath='{.status}'

3. A reference to a database that is not in the team, or is on another cloud, is an infrastructure failure and not a pending binding. See the first section.

Never put the password in the claim. Admission refuses names that start with `DB_` when a database is bound, and git is public.

## It does not go away after it was deleted

1. Check that one pull request removed both files, the claim and its catalog entity.
2. A team's last claim is not deleted by the merge. Argo CD refuses to empty a team, so that a wrong commit cannot delete everything a team owns. The operator first looks at what is still there, and then runs one sync with prune.

        kubectl -n <team> get database,webservice

        kubectl -n argocd patch application <team> --type merge -p '{"operation":{"sync":{"prune":true}}}'

   The sync deletes everything of this team that is no longer in git, databases too. A Database with `deletionPolicy: Delete` loses its data, with no final snapshot. One with `Retain`, the default, stays in the cloud and stays billed until someone deletes it there.
3. On AWS a service takes about five minutes to go, because it drains first.
4. If it is still there, find the resource that is stuck and why.

        kubectl get managed -n <team>
        kubectl -n <team> describe <the full name that the first command printed>

   Use the full name, such as `service.ecs.aws.m.upbound.io/<resource>`. A short kind like Service finds the wrong thing.

5. Do not remove a finalizer to make it disappear. That can leave a cloud resource running and billing with nothing tracking it. Remove one only after the cloud itself shows that the resource is gone.
6. The Service template also made a repository. The platform does not delete it, `scripts/check-scaffolded-repos.sh` lists the ones that are left.

## Every service reads unknown

The platform itself is the likely cause, and not the services.

- "The platform controller for this service is not running" or "Argo CD last compared this team's claims more than 5 minutes ago" means that the control plane is stopped or in trouble. Changes wait until it is back.
- "The status is not available right now" in the tab means that Backstage could not read the status API. Restart it first.

        kubectl -n status-api rollout restart deployment/status-api
        kubectl -n status-api rollout status deployment/status-api

  If the pod shows ErrImageNeverPull, its image is not on the server, for example after a restore. Then run these in `bootstrap/k3s`, one after the other. The last one also checks the answers.

        make status-api-build
        make status-api-image
        make status-api-install
