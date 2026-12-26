# Runbook for a web service

Every web service in the catalog links here. Start at its Status tab in Backstage, find the signal that is not ok, and go to the section below that matches its message.

A team fixes its service with a pull request. Commands with kubectl are for the platform operator, with `make cp-tunnel` open in `bootstrap/k3s`. Replace `<team>` and `<name>`.

Unknown and stale never mean that the service is down. They mean that nobody has a current reading. The service can still be answering, so try its address first. An internal service answers only from inside its cloud network.

## It was never created, or a change is not applied

The GitOps signal reads failed or progressing, or the infrastructure signal says "The platform could not apply this service".

1. Check that the pull request is merged. Argo CD reads main and nothing else.
2. "The claim in git is not applied yet" usually passes by itself within a few minutes.
3. For "Argo CD could not apply this team's claims", the operator reads the refusal. A policy refusal names the policy and the reason. The fix is a new pull request with the claim corrected.

        kubectl -n argocd get application <team> -o jsonpath='{.status.operationState.message}'

4. For "The platform could not apply this service", the operator reads the Synced condition. A database that does not exist, or is on another cloud, shows here.

        kubectl -n <team> describe webservice <name>

5. "Some of this service's resources are not ready yet" is normal during a first create.

Do not create or edit the cloud resource by hand. The platform puts back what git says. The one exception is below.

### On Azure the first release failed and stays failed

The message says "the first create of this service failed", what happens next, and Azure's reason. The Container App is in state Failed, and the provider cannot read it any more. A common cause is that ECR Public limited the anonymous pull of the image.

- "The platform removes the failed app and creates it again" means that the app cleaner is at work. It tries three times, after 2, 5 and 15 minutes. Wait.
- "is not tried again" means that all three failed. Remove the cause and go on below, or deploy another digest, which gets three tries of its own.
- "It does not recover by itself" means that the cleaner is not installed or has stopped. The operator runs `make azure-app-cleaner` in `bootstrap/k3s`, or goes on below.

The cleaner has not run live yet. Its log says what it does, and it names an app that it leaves alone because Azure does not say whether it was ever ready.

        kubectl -n azure-app-cleaner logs deployment/azure-app-cleaner

1. See the state and the cause.

        az containerapp show -n idp-<team>-<name> -g rg-idp-platform-us-east-apps --query properties.provisioningState -o tsv
        kubectl -n <team> describe containerapp.containerapp.azure.m.upbound.io

2. If the pull was limited, pull the image once through the registry cache, and repeat until it works. `<image>` is the image of the claim without `public.ecr.aws/`, digest included.

        az acr login -n <registry>
        docker pull --platform linux/amd64 <registry>.azurecr.io/ecr-public/<image>

3. Retire the claim with a reviewed pull request. If it is the team's last claim, the prune below is needed.
4. If the removal hangs on `ResourceNotProvisioned`, the operator deletes the failed app by hand. Check the name first. Only do this for an app that was never released, because it has served nobody yet.

        az containerapp delete -n idp-<team>-<name> -g rg-idp-platform-us-east-apps

5. When the claim is gone, bring it back with a second pull request.

The steps by hand were run live once, on 2026-12-25 (ADR-0029).

## The new release does not become ready

The release reads failed, with "The new release did not become ready". This is what a failed health check or a failed database migration looks like.

1. Check the App health signal. "The last revision confirmed ready is not the requested release" means that the earlier release is the one last confirmed ready. In the platform's failed release tests the earlier release kept serving on all three clouds.
2. Read the service's logs in its cloud. The status page never shows log text, because it can hold a secret.
3. Go back to the last good digest. For a service made with the Service template, run the Deploy template with that digest. For one made with the WebService template, open a pull request that sets `image` in the claim. Rollback goes through review like every other change.
4. The Deploy template changes the image and keeps every other value. When the bad change was the port, the health path or the size, open a pull request that puts that value back, in the claim and in its catalog entity.
5. A rollback changes the image and not the data. A migration that already ran stays, so the earlier release has to work on the new schema.

A release that keeps reading "rolling out", or accepted and not confirmed ready, is not deployed. Wait for ready or go back.

## The database is not bound

The Database signal says "The service is not running with its database's current credentials yet".

1. This is normal for a few minutes after a create or a password rotation.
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
