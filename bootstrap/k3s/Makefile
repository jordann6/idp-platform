KUBECONFIG    := $(HOME)/.kube/idp-k3s.yaml
KCTL          := kubectl --kubeconfig $(KUBECONFIG) --context idp-k3s
ISSUER_TF     := ../aws/oidc-issuer
PUBLISH_TF    := ../aws/ci-publish
APPS_ORG      := idp-platform-apps
AUTH_TF       := ../aws/crossplane-auth
GCP_AUTH_TF   := ../gcp/crossplane-auth
AZURE_AUTH_TF := ../azure/crossplane-auth
DISCOVERY_DIR := $(ISSUER_TF)/discovery
CP_TF         := ../aws/control-plane
EGRESS_TF     := ../aws/egress

# ADR-0027: the control plane is the EC2 instance, the only Ansible host. make
# cp-tunnel serves its API on 127.0.0.1:6443 on the Mac, so the kubeconfig and
# every kubectl target point there. The Lima VM (ADR-0010) was removed after
# P5 passed.
# macOS kills Ansible's forked workers once the aws_ssm connection has loaded
# botocore ("A worker was found in a dead state"). No effect on Linux.
export OBJC_DISABLE_INITIALIZE_FORK_SAFETY := YES
CP_ID          = $$(terraform -chdir=$(CP_TF) output -raw instance_id)
CP_VARS        = -e cp_instance_id=$$(terraform -chdir=../$(CP_TF) output -raw instance_id) -e cp_transfer_bucket=$$(terraform -chdir=../$(CP_TF) output -raw transfer_bucket) -e cp_backup_bucket=$$(terraform -chdir=../$(CP_TF) output -raw backup_bucket) -e cp_kms_key_arn=$$(terraform -chdir=../$(CP_TF) output -raw backup_kms_key_arn)

# Provider Healthy can read True before the runtime pod exists, so also wait
# for the provider pod itself to be Ready. Crossplane v2 keeps a provider's
# deployment at zero replicas until one of its MRDs is active, so the MRAP
# must be applied before this wait or it never returns.
define wait_provider_pod
	until $(KCTL) -n crossplane-system get pod -l pkg.crossplane.io/provider=$(1) -o name | grep -q .; do sleep 2; done
	$(KCTL) -n crossplane-system wait pod -l pkg.crossplane.io/provider=$(1) --for=condition=Ready --timeout=600s
endef

# Removing a family provider marks its ClusterProviderConfig for deletion,
# held by the in-use finalizer until the provider returns and clears it. On a
# reinstall, applying the config while it is still terminating is a no-op and
# the provider then deletes it, so wait for the old object to go first.
define wait_config_settled
	@if $(KCTL) get $(1) -o jsonpath='{.metadata.deletionTimestamp}' 2>/dev/null | grep -q .; then echo "waiting for terminating $(1)"; $(KCTL) wait --for=delete $(1) --timeout=300s; fi
endef

.PHONY: k3s k3s-check verify discovery-docs guard-no-managed

k3s:
	cd ansible && ansible-playbook k3s.yml --limit idp-control-plane -e issuer_url=$$(terraform -chdir=../$(ISSUER_TF) output -raw issuer_url) $(CP_VARS)

k3s-check:
	cd ansible && ansible-playbook k3s.yml --limit idp-control-plane --check --diff -e issuer_url=$$(terraform -chdir=../$(ISSUER_TF) output -raw issuer_url) $(CP_VARS)

# ADR-0027 session order: terraform apply bootstrap/aws/egress, make cp-start,
# make cp-tunnel (its own terminal), work, make cp-stop, terraform destroy
# bootstrap/aws/egress. The instance reaches SSM only through the NAT, so
# cp-start refuses without it and egress is destroyed only after cp-stop.
.PHONY: cp-start cp-tunnel cp-snapshot cp-stop cp-memory ansible-deps

NAT_SETTLE_SECONDS := 180

# The aws_ssm connection plugin and its pinned collections. community.aws 12
# expects boto3 1.38 or later in the Python that runs Ansible.
ansible-deps:
	ansible-galaxy collection install -r ansible/requirements.yml

cp-start:
	@n=$$(aws ec2 describe-nat-gateways --region us-east-1 --filter Name=tag:Project,Values=idp-platform Name=state,Values=available --query 'length(NatGateways)' --output text); test "$$n" -ge 1 || { echo "Refusing: no egress NAT gateway, so the instance cannot reach SSM. Apply bootstrap/aws/egress first."; exit 1; }
	@# A NAT gateway reads available before it forwards traffic (about two minutes
	@# on 2026-12-09). An instance booted in that gap times out reaching SSM and
	@# its agent hibernates, so wait until the gateway is three minutes old.
	@created=$$(aws ec2 describe-nat-gateways --region us-east-1 --filter Name=tag:Project,Values=idp-platform Name=state,Values=available --query 'NatGateways[0].CreateTime' --output text) && \
	age=$$(( $$(date -u +%s) - $$(python3 -c 'import sys,datetime; print(int(datetime.datetime.fromisoformat(sys.argv[1]).timestamp()))' "$$created") )) && \
	if [ "$$age" -lt $(NAT_SETTLE_SECONDS) ]; then echo "NAT gateway is $${age}s old; waiting until it is $(NAT_SETTLE_SECONDS)s"; sleep $$(( $(NAT_SETTLE_SECONDS) - age )); fi
	@id=$(CP_ID) && test -n "$$id" && aws ec2 start-instances --region us-east-1 --instance-ids $$id --query 'StartingInstances[0].CurrentState.Name' --output text && aws ec2 wait instance-running --region us-east-1 --instance-ids $$id && \
	until [ "$$(aws ssm describe-instance-information --region us-east-1 --filters Key=InstanceIds,Values=$$id --query 'InstanceInformationList[0].PingStatus' --output text)" = Online ]; do sleep 10; done && echo "$$id is Online in SSM"

# Runs in the foreground; leave it open in its own terminal for kubectl,
# helm, and kubectl port-forward to Backstage.
cp-tunnel:
	aws ssm start-session --region us-east-1 --target $(CP_ID) --document-name AWS-StartPortForwardingSession --parameters '{"portNumber":["6443"],"localPortNumber":["6443"]}'

SNAPSHOT_NAME ?= session

cp-snapshot:
	cd ansible && ansible idp-control-plane --become -m ansible.builtin.command -a "/usr/local/bin/k3s etcd-snapshot save --name $(SNAPSHOT_NAME)" $(CP_VARS)

# The ADR-0010 stop guard, carried over by ADR-0027: stopping with live managed resources
# leaves billed cloud resources with no controller. A snapshot goes to S3
# first, so the latest state survives the stop.
cp-stop: guard-no-managed cp-snapshot
	@id=$(CP_ID) && test -n "$$id" && aws ec2 stop-instances --region us-east-1 --instance-ids $$id --query 'StoppingInstances[0].CurrentState.Name' --output text && aws ec2 wait instance-stopped --region us-east-1 --instance-ids $$id && echo "$$id stopped. Destroy bootstrap/aws/egress next."

# ADR-0027 sizing rule: move to t4g.xlarge if the node passes 85% memory with
# all three provider sets, Argo, Kyverno, and Backstage running.
cp-memory:
	$(KCTL) top node
	$(KCTL) top pod -A --sort-by=memory | head -20

# ADR-0028 restore onto a new instance (acceptance P5). Order, one command at a
# time: cp-restore-record, cp-handover CONFIRM=handover, terraform apply of
# bootstrap/aws/control-plane with the next generation active, cp-start,
# cp-restore, cp-tunnel, cp-restore-check, cp-restore-release. Records stay on
# the Mac in RESTORE_DIR, never in Git: the external names carry the AWS
# account ID and the GCP project ID, so no target prints them.
.PHONY: cp-restore-record cp-handover cp-restore cp-restore-check cp-restore-release restore-cloud-inventory

RESTORE_DIR      := $(HOME)/.cache/idp-platform/restore
# Reads every managed kind at its storage version, so it works while the
# providers that serve conversion webhooks are held at zero.
MANAGED_NAMES    := ./managed-names.sh $(KCTL)

cp-restore-record:
	@mkdir -p $(RESTORE_DIR) && chmod 700 $(RESTORE_DIR)
	$(KCTL) get --raw /.well-known/openid-configuration | shasum -a 256 | cut -d' ' -f1 > $(RESTORE_DIR)/issuer.sha256
	$(KCTL) get --raw /openid/v1/jwks | shasum -a 256 | cut -d' ' -f1 > $(RESTORE_DIR)/jwks.sha256
	$(MANAGED_NAMES) > $(RESTORE_DIR)/external-names.txt
	@n=$$(grep -c . $(RESTORE_DIR)/external-names.txt || true); test "$$n" -ge 1 || { echo "Refusing: no managed resources to carry across. P5 needs one verify resource per cloud."; exit 1; }; \
	echo "Recorded issuer $$(cat $(RESTORE_DIR)/issuer.sha256), JWKS $$(cat $(RESTORE_DIR)/jwks.sha256), and $$n managed resources:"; \
	awk '{print "  " $$1, $$2 "/" $$3}' $(RESTORE_DIR)/external-names.txt

# The one stop that skips the stop guard, on purpose: the managed resources are
# handed to the restored control plane, not left without one. The snapshot is
# taken after cp-restore-record so it holds the recorded state.
cp-handover:
	@test "$(CONFIRM)" = handover || { echo "Refusing: cp-handover stops the control plane with live managed resources. Run make cp-handover CONFIRM=handover."; exit 1; }
	@test -s $(RESTORE_DIR)/jwks.sha256 && test -s $(RESTORE_DIR)/external-names.txt || { echo "Refusing: run make cp-restore-record first."; exit 1; }
	$(MAKE) cp-snapshot SNAPSHOT_NAME=handover
	@id=$(CP_ID) && test -n "$$id" && echo "$$id" > $(RESTORE_DIR)/old-instance.txt && \
	aws ec2 stop-instances --region us-east-1 --instance-ids $$id --query 'StoppingInstances[0].CurrentState.Name' --output text && \
	aws ec2 wait instance-stopped --region us-east-1 --instance-ids $$id && \
	echo "$$id stopped with its managed resources handed over. Next: apply bootstrap/aws/control-plane with the next generation active, then make cp-start and make cp-restore."

# Two control planes with the same identity would reconcile the same cloud
# resources, so every other generation must be stopped first.
cp-restore:
	@id=$(CP_ID) && test -n "$$id" && \
	others=$$(aws ec2 describe-instances --region us-east-1 --filters Name=tag:Role,Values=idp-control-plane Name=instance-state-name,Values=pending,running,stopping --query "Reservations[].Instances[?InstanceId!='$$id'].InstanceId" --output text) && \
	test -z "$$others" || { echo "Refusing: another control plane instance is not stopped ($$others). Run make cp-handover CONFIRM=handover on it first."; exit 1; }
	cd ansible && ansible-playbook restore.yml --limit idp-control-plane -e issuer_url=$$(terraform -chdir=../$(ISSUER_TF) output -raw issuer_url) $(CP_VARS) $(if $(SNAPSHOT),-e restore_snapshot=$(SNAPSHOT))

# Acceptance P5 comparisons. Safe with Crossplane held at zero. Events newer
# than the new node only: events live an hour in etcd, so the snapshot brings
# back the old instance's CreatedExternalResource events for the verify
# resources it created.
cp-restore-check:
	@test -s $(RESTORE_DIR)/jwks.sha256 || { echo "No record in $(RESTORE_DIR). Run make cp-restore-record before the handover."; exit 1; }
	@$(KCTL) --request-timeout=15s get --raw /readyz >/dev/null 2>&1 || { echo "Refusing: the API server does not answer on 127.0.0.1:6443. Check that make cp-tunnel targets the active instance and that no older tunnel holds the port."; exit 1; }
	@fail=0; \
	now=$$($(KCTL) get --raw /.well-known/openid-configuration | shasum -a 256 | cut -d' ' -f1); \
	if [ "$$now" = "$$(cat $(RESTORE_DIR)/issuer.sha256)" ]; then echo "PASS issuer document $$now"; else echo "FAIL issuer document $$now, recorded $$(cat $(RESTORE_DIR)/issuer.sha256)"; fail=1; fi; \
	now=$$($(KCTL) get --raw /openid/v1/jwks | shasum -a 256 | cut -d' ' -f1); \
	if [ "$$now" = "$$(cat $(RESTORE_DIR)/jwks.sha256)" ]; then echo "PASS JWKS $$now"; else echo "FAIL JWKS $$now, recorded $$(cat $(RESTORE_DIR)/jwks.sha256)"; fail=1; fi; \
	current=$$(mktemp); if ! $(MANAGED_NAMES) > "$$current"; then echo "FAIL cannot read managed resources"; rm -f "$$current"; exit 1; fi; \
	if cmp -s "$$current" $(RESTORE_DIR)/external-names.txt; then echo "PASS external names, $$(grep -c . "$$current") managed resources unchanged"; \
	else echo "FAIL external names differ (kind namespace/name, < recorded, > now):"; \
	  awk '{print $$1, $$2 "/" $$3, ($$4 == "<none>" ? "no-external-name" : "external-name-set")}' $(RESTORE_DIR)/external-names.txt > "$$current".before; \
	  awk '{print $$1, $$2 "/" $$3, ($$4 == "<none>" ? "no-external-name" : "external-name-set")}' "$$current" > "$$current".after; \
	  diff "$$current".before "$$current".after | grep '^[<>]'; rm -f "$$current".before "$$current".after; \
	  echo "  (rows that read the same above differ only in the external name value, which is not printed)"; fail=1; fi; rm -f "$$current"; \
	node=$$($(KCTL) get nodes -o jsonpath='{.items[0].metadata.creationTimestamp}'); \
	created=$$($(KCTL) get events -A --field-selector reason=CreatedExternalResource -o json | python3 -c 'import json,sys; c=sys.argv[1]; print(sum(1 for e in json.load(sys.stdin)["items"] if max(e.get("lastTimestamp") or "", e.get("eventTime") or "", e["metadata"]["creationTimestamp"]) >= c))' "$$node"); \
	if [ "$$created" = 0 ]; then echo "PASS no CreatedExternalResource event since the new node registered ($$node)"; else echo "FAIL $$created CreatedExternalResource events since $$node"; fail=1; fi; \
	echo "crossplane-system replicas:"; $(KCTL) -n crossplane-system get deployment -o custom-columns=NAME:.metadata.name,REPLICAS:.spec.replicas,READY:.status.readyReplicas --no-headers | sed 's/^/  /'; \
	exit $$fail

# Run only after cp-restore-check passes with Crossplane at zero. Crossplane
# core then reconciles the provider deployments from their runtime configs.
cp-restore-release:
	$(KCTL) -n crossplane-system scale deployment --all --replicas=1
	$(KCTL) -n crossplane-system rollout status deployment/crossplane --timeout=300s
	until $(KCTL) -n crossplane-system get pod -l pkg.crossplane.io/provider -o name | grep -q .; do sleep 2; done
	$(KCTL) -n crossplane-system wait pod -l pkg.crossplane.io/provider --for=condition=Ready --timeout=600s
	$(KCTL) wait managed --all -A --for=condition=Ready --timeout=600s
	$(MAKE) cp-restore-check
	$(MAKE) restore-cloud-inventory

# Read-only. Exactly one verify resource per cloud, and on AWS and GCP it is the
# one Terraform names. Prints counts only, since the names carry account and
# project IDs.
restore-cloud-inventory:
	@fail=0; \
	want=$$(terraform -chdir=$(AUTH_TF) output -raw verify_bucket_name); prefix=$$(printf '%s' "$$want" | sed 's/[0-9]*$$//'); \
	got=$$(aws s3api list-buckets --query "Buckets[?starts_with(Name, '$$prefix')].Name" --output text | tr '\t' '\n' | grep -c . || true); \
	if [ "$$got" = 1 ] && aws s3api head-bucket --bucket "$$want" >/dev/null 2>&1; then echo "PASS AWS one verify bucket, the expected one"; else echo "FAIL AWS $$got verify buckets"; fail=1; fi; \
	got=$$(az group list --tag Environment=verify --query "[].name" -o tsv | grep -c . || true); \
	if [ "$$got" = 1 ] && [ "$$(az group list --tag Environment=verify --query '[0].name' -o tsv)" = rg-idp-platform-verify ]; then echo "PASS Azure one verify resource group, rg-idp-platform-verify"; else echo "FAIL Azure $$got verify resource groups"; fail=1; fi; \
	want=$$(terraform -chdir=$(GCP_AUTH_TF) output -raw verify_bucket_name); project=$$(terraform -chdir=$(GCP_AUTH_TF) output -raw project_id); \
	names=$$(gcloud storage buckets list --project "$$project" --filter=labels.environment=verify --format='value(name)'); got=$$(printf '%s\n' "$$names" | grep -c . || true); \
	if [ "$$got" = 1 ] && [ "$$names" = "$$want" ]; then echo "PASS GCP one verify bucket, the expected one"; else echo "FAIL GCP $$got verify buckets"; fail=1; fi; \
	exit $$fail

verify:
	$(KCTL) get nodes -o wide
	$(KCTL) get --raw /.well-known/openid-configuration
	@echo

discovery-docs:
	$(KCTL) get --raw /.well-known/openid-configuration > $(DISCOVERY_DIR)/openid-configuration.json
	$(KCTL) get --raw /openid/v1/jwks > $(DISCOVERY_DIR)/jwks.json
	@grep -q "$$(terraform -chdir=$(ISSUER_TF) output -raw issuer_url)" $(DISCOVERY_DIR)/openid-configuration.json || (echo "issuer in discovery doc does not match Terraform output" && exit 1)
	@echo "Wrote discovery docs to $(DISCOVERY_DIR)"

# ADR-0010, carried over by ADR-0027: stopping or replacing the control plane
# with live managed resources leaves billed cloud resources with no controller
# reconciling them.
guard-no-managed:
	@$(KCTL) get --raw /readyz >/dev/null 2>&1 || (echo "Refusing: cluster unreachable, so live managed resources cannot be ruled out. Start the control plane (make cp-start and make cp-tunnel) first." && exit 1)
	@# A fresh discovery cache: a cached copy that still lists a provider's
	@# just-deleted kinds makes the managed category query fail (2026-12-09).
	@d=$$(mktemp -d) && trap 'rm -rf "$$d"' EXIT && \
	out=$$($(KCTL) --cache-dir="$$d" get managed -A -o name 2>/dev/null) || { \
	  crds=$$($(KCTL) get crd -o jsonpath='{range .items[*]}{.spec.names.categories}{"\n"}{end}') || { echo "Refusing: cannot list managed resources or CRDs, so live ones cannot be ruled out."; exit 1; }; \
	  if printf '%s\n' "$$crds" | grep -q '"managed"'; then echo "Refusing: cannot list managed resources, so live ones cannot be ruled out."; exit 1; fi; \
	  echo "No CRD is in the managed category (no providers installed), so no managed resource can exist."; out=""; }; \
	count=$$(printf '%s' "$$out" | grep -c . || true); \
	if [ "$$count" != "0" ]; then echo "Refusing: $$count Crossplane managed resources still exist. Delete XRs first."; exit 1; fi

CROSSPLANE_VERSION := 2.4.2

.PHONY: crossplane-install aws-provider aws-verify aws-verify-delete aws-ingress aws-ingress-clean aws-database-remove azure-database-remove

crossplane-install:
	helm repo add crossplane-stable https://charts.crossplane.io/stable --force-update
	helm upgrade --install crossplane crossplane-stable/crossplane --version $(CROSSPLANE_VERSION) --namespace crossplane-system --create-namespace --kubeconfig $(KUBECONFIG) --kube-context idp-k3s --values crossplane/values.yaml --wait

# Sub-providers installed for the current phase; must match providers.yaml.
# DATABASE=1 adds the Database sub-providers from database.yaml on AWS and
# Azure (GCP's sql is always installed), and on all three clouds the binding
# sub-providers from binding.yaml (ADR-0029: cloud secret store, per-app
# identity). They stay out by default for the memory budget (ADR-0010) and
# are removed with <cloud>-database-remove.
DATABASE ?= 0
AWS_SUBPROVIDERS := provider-aws-ecs provider-aws-elbv2
AWS_BINDING_KINDS := secrets.secretsmanager.aws.m.upbound.io secretversions.secretsmanager.aws.m.upbound.io roles.iam.aws.m.upbound.io rolepolicies.iam.aws.m.upbound.io
ifeq ($(DATABASE),1)
AWS_SUBPROVIDERS += provider-aws-rds provider-aws-secretsmanager provider-aws-iam
endif

# Refuse when any managed resource of the given kinds exists: deleting their
# provider would leave the cloud resources without a controller. A kind whose
# CRD is already gone counts as zero.
define refuse_if_managed
	@n=$$( for k in $(1); do $(KCTL) get $$k -A -o name 2>/dev/null; done | grep -c . || true); if [ "$$n" != "0" ]; then echo "Refusing: $$n $(2) resources still exist. Delete the Database and WebService XRs first."; exit 1; fi
endef
INGRESS_TF       := ../aws/ingress

aws-provider:
	$(KCTL) apply -f ../../crossplane/providers/aws/runtime-config.yaml
	$(KCTL) apply -f ../../crossplane/providers/aws/providers.yaml
	$(if $(filter 1,$(DATABASE)),$(KCTL) apply -f ../../crossplane/providers/aws/database.yaml)
	$(if $(filter 1,$(DATABASE)),$(KCTL) apply -f ../../crossplane/providers/aws/binding.yaml)
	$(KCTL) wait provider.pkg.crossplane.io/provider-family-aws $(addprefix provider.pkg.crossplane.io/,$(AWS_SUBPROVIDERS)) --for=condition=Healthy=True --timeout=600s
	$(KCTL) apply -f ../../crossplane/providers/aws/mrap.yaml
	$(if $(filter 1,$(DATABASE)),$(KCTL) apply -f ../../crossplane/providers/aws/mrap-database.yaml)
	$(if $(filter 1,$(DATABASE)),$(KCTL) apply -f ../../crossplane/providers/aws/mrap-binding.yaml)
	for p in $(AWS_SUBPROVIDERS); do until $(KCTL) -n crossplane-system get pod -l pkg.crossplane.io/provider=$$p -o name | grep -q .; do sleep 2; done; $(KCTL) -n crossplane-system wait pod -l pkg.crossplane.io/provider=$$p --for=condition=Ready --timeout=600s || exit 1; done
	$(call wait_config_settled,clusterproviderconfig.aws.m.upbound.io/aws)
	@arn=$$(terraform -chdir=$(AUTH_TF) output -raw provider_role_arn) && test -n "$$arn" && sed "s|__PROVIDER_ROLE_ARN__|$$arn|" ../../crossplane/providers/aws/cluster-provider-config.yaml | $(KCTL) apply -f -

# The verify sub-provider is installed here and removed by aws-verify-delete,
# so it never stays in the memory budget (crossplane/providers/aws/verify.yaml).
aws-verify:
	$(KCTL) apply -f ../../crossplane/providers/aws/verify.yaml
	$(KCTL) wait provider.pkg.crossplane.io/provider-aws-s3 --for=condition=Healthy=True --timeout=600s
	$(KCTL) apply -f ../../crossplane/providers/aws/mrap-verify.yaml
	$(call wait_provider_pod,provider-aws-s3)
	@# The CRD and a Ready pod can precede the provider's conversion webhook
	@# (a 502 on the first apply, seen on GCP), so wait until a server dry run passes.
	@bucket=$$(terraform -chdir=$(AUTH_TF) output -raw verify_bucket_name) && test -n "$$bucket" && \
	until sed "s|__VERIFY_BUCKET_NAME__|$$bucket|" ../../crossplane/verify/aws-bucket.yaml | $(KCTL) apply --dry-run=server -f - >/dev/null 2>&1; do sleep 3; done && \
	sed "s|__VERIFY_BUCKET_NAME__|$$bucket|" ../../crossplane/verify/aws-bucket.yaml | $(KCTL) apply -f -
	$(KCTL) -n idp-verify wait bucket.s3.aws.m.upbound.io/verify --for=condition=Ready --timeout=300s
	$(KCTL) -n idp-verify get bucket.s3.aws.m.upbound.io/verify

aws-verify-delete:
	$(KCTL) -n idp-verify delete bucket.s3.aws.m.upbound.io/verify --wait
	$(KCTL) delete -f ../../crossplane/providers/aws/mrap-verify.yaml --ignore-not-found
	$(KCTL) delete -f ../../crossplane/providers/aws/verify.yaml --ignore-not-found

# Tries of 5 seconds each for the release checker's first reading.
AWS_READING_TRIES ?= 36

# ADR-0022: the ingress ARNs and the cache registry embed the account ID, so
# they reach the Composition through a bootstrap-only EnvironmentConfig
# generated from bootstrap/aws/ingress outputs, never through git or Argo.
aws-ingress:
	@pub=$$(terraform -chdir=$(INGRESS_TF) output -raw public_listener_arn) && int=$$(terraform -chdir=$(INGRESS_TF) output -raw internal_listener_arn) && role=$$(terraform -chdir=$(INGRESS_TF) output -raw execution_role_arn) && reg=$$(terraform -chdir=$(INGRESS_TF) output -raw ecr_cache_registry) && sg=$$(terraform -chdir=$(INGRESS_TF) output -raw tasks_security_group_id) && test -n "$$pub" && test -n "$$role" && test -n "$$reg" && test -n "$$sg" && sed -e "s|__PUBLIC_LISTENER_ARN__|$$pub|" -e "s|__INTERNAL_LISTENER_ARN__|$$int|" -e "s|__EXECUTION_ROLE_ARN__|$$role|" -e "s|__ECR_CACHE_REGISTRY__|$$reg|" -e "s|__TASKS_SECURITY_GROUP_ID__|$$sg|" ../../crossplane/providers/aws/platform-aws-ingress.yaml | $(KCTL) apply -f -
	@# The readiness checker. Its state object is created once and never applied
	@# over, because the checker owns the data.
	@role=$$(terraform -chdir=$(AUTH_TF) output -raw release_checker_role_arn) && test -n "$$role" && \
	$(KCTL) create namespace aws-release-checker --dry-run=client -o yaml | $(KCTL) apply -f - && \
	$(KCTL) -n aws-release-checker create configmap aws-release-checker-ids --from-literal=AWS_ROLE_ARN=$$role --dry-run=client -o yaml | $(KCTL) apply -f -
	$(KCTL) get environmentconfig aws-release-state >/dev/null 2>&1 || $(KCTL) create -f ../../platform/aws-release-checker/state.yaml
	$(KCTL) apply -k ../../platform/aws-release-checker
	@# Restarted every time, because the pod reads its role only at start. Then
	@# wait for a result written after the restart. An unchanged one is written
	@# again within 75 seconds.
	$(KCTL) -n aws-release-checker rollout restart deployment/aws-release-checker
	$(KCTL) -n aws-release-checker rollout status deployment/aws-release-checker --timeout=180s
	@seen() { $(KCTL) get environmentconfig aws-release-state -o jsonpath='{.data.awsReleases.observedAt}'; }; \
	before=$$(seen) || exit 1; i=0; \
	while [ $$i -lt $(AWS_READING_TRIES) ]; do \
		now=$$(seen) || now=; \
		if [ -n "$$now" ] && [ "$$now" != "$$before" ]; then echo "release checker: fresh reading at $$now"; exit 0; fi; \
		i=$$((i + 1)); sleep 5; \
	done; \
	echo "release checker: no fresh reading, so every AWS release reads Unknown. A new role can take a minute to apply; run make aws-ingress again."; \
	$(KCTL) -n aws-release-checker logs deployment/aws-release-checker --tail=5; exit 1

# The pull-through cache creates repositories under ecr-public/ on first pull,
# outside Terraform. Run before destroying bootstrap/aws/ingress so no image
# storage outlives the session.
aws-ingress-clean:
	@for r in $$(aws ecr describe-repositories --region us-east-1 --query "repositories[?starts_with(repositoryName, 'ecr-public/')].repositoryName" --output text); do echo "deleting $$r"; aws ecr delete-repository --region us-east-1 --repository-name $$r --force --query 'repository.repositoryName' --output text || exit 1; done
	-$(KCTL) delete environmentconfig platform-aws-ingress --ignore-not-found
	-$(KCTL) delete -k ../../platform/aws-release-checker --ignore-not-found
	-$(KCTL) delete environmentconfig aws-release-state --ignore-not-found

# ADR-0017: re-adopt an RDS instance after a control plane rebuild. The new MR
# cannot create (DBInstanceAlreadyExists), so look up the AWS-assigned
# resource ID and set it as the external name. The rebuilt control plane also
# generated a new master password, and the provider cannot read the old one
# back from RDS, so push the new one; otherwise the connection Secret holds a
# password RDS never received. The password reaches the AWS CLI through a
# private temporary file, removed on exit, never on the command line.
# ADR-0029: a retained Secrets Manager secret is the same kind of leak. Its
# external name is its ARN, which ends in a random suffix, so the new MR's
# CreateSecret fails with ResourceExistsException until the ARN is looked up
# by the secret's fixed name and set. Its new SecretVersion then writes the
# rebuilt password, the same one pushed to RDS below. A Database whose secret
# was deleted (deletionPolicy Delete) has nothing to adopt; the step says so.
.PHONY: rds-readopt
rds-readopt:
	@test -n "$(NS)" && test -n "$(NAME)" || { echo "usage: make rds-readopt NS=<namespace> NAME=<database>"; exit 1; }
	@id=$$(aws rds describe-db-instances --region us-east-1 --db-instance-identifier idp-$(NS)-$(NAME) --query 'DBInstances[0].DbiResourceId' --output text) && test -n "$$id" && \
	mr=$$($(KCTL) -n $(NS) get instance.rds.aws.m.upbound.io -l crossplane.io/composite=$(NAME) -o name) && test -n "$$mr" && \
	$(KCTL) -n $(NS) annotate $$mr crossplane.io/external-name=$$id --overwrite
	@err=$$(mktemp) && trap 'rm -f '$$err EXIT && \
	if arn=$$(aws secretsmanager describe-secret --region us-east-1 --secret-id idp/$(NS)/$(NAME) --query ARN --output text 2> $$err); then :; \
	elif grep -q ResourceNotFoundException $$err; then arn=; else cat $$err >&2; exit 1; fi && \
	if [ -z "$$arn" ]; then echo "no retained secret idp/$(NS)/$(NAME); the Composition creates one"; else \
	mr=$$($(KCTL) -n $(NS) get secret.secretsmanager.aws.m.upbound.io -l crossplane.io/composite=$(NAME) -o name) && test -n "$$mr" && \
	$(KCTL) -n $(NS) annotate $$mr crossplane.io/external-name=$$arn --overwrite; fi
	@until $(KCTL) -n $(NS) get secret $(NAME)-master >/dev/null 2>&1; do sleep 5; done
	@req=$$(mktemp) && chmod 600 $$req && trap 'rm -f '$$req EXIT && \
	$(KCTL) -n $(NS) get secret $(NAME)-master -o jsonpath='{.data.password}' | python3 -c 'import base64,json,sys; print(json.dumps({"DBInstanceIdentifier": sys.argv[1], "MasterUserPassword": base64.b64decode(sys.stdin.read()).decode(), "ApplyImmediately": True}))' idp-$(NS)-$(NAME) > $$req && \
	aws rds modify-db-instance --region us-east-1 --cli-input-json file://$$req --query 'DBInstance.PendingModifiedValues' --output json

# Remove the Database sub-provider once no Database managed resource is left
# on that cloud: deleting a provider under a live managed resource would leave
# the cloud resource without a controller.
aws-database-remove:
	@n=$$($(KCTL) get instances.rds.aws.m.upbound.io -A -o name 2>/dev/null | grep -c . || true); if [ "$$n" != "0" ]; then echo "Refusing: $$n RDS instances still exist. Delete the Database XRs first."; exit 1; fi
	$(call refuse_if_managed,$(AWS_BINDING_KINDS),secret or app identity)
	$(KCTL) delete -f ../../crossplane/providers/aws/mrap-database.yaml --ignore-not-found
	$(KCTL) delete -f ../../crossplane/providers/aws/mrap-binding.yaml --ignore-not-found
	$(KCTL) delete provider.pkg.crossplane.io/provider-aws-rds --ignore-not-found
	$(KCTL) delete -f ../../crossplane/providers/aws/binding.yaml --ignore-not-found

azure-database-remove:
	@n=$$( { $(KCTL) get flexibleservers.dbforpostgresql.azure.m.upbound.io -A -o name 2>/dev/null; $(KCTL) get flexibleserverdatabases.dbforpostgresql.azure.m.upbound.io -A -o name 2>/dev/null; } | grep -c . || true); if [ "$$n" != "0" ]; then echo "Refusing: $$n Flexible Server resources still exist. Delete the Database XRs first."; exit 1; fi
	$(call refuse_if_managed,$(AZURE_BINDING_KINDS),secret or app identity)
	$(KCTL) delete -f ../../crossplane/providers/azure/mrap-database.yaml --ignore-not-found
	$(KCTL) delete -f ../../crossplane/providers/azure/mrap-binding.yaml --ignore-not-found
	$(KCTL) delete -f ../../crossplane/providers/azure/database.yaml --ignore-not-found
	$(KCTL) delete -f ../../crossplane/providers/azure/binding.yaml --ignore-not-found

# Sub-providers installed for the current phase; must match providers.yaml.
AZURE_SUBPROVIDERS := provider-azure-containerapp
ifeq ($(DATABASE),1)
AZURE_SUBPROVIDERS += provider-azure-dbforpostgresql provider-azure-keyvault provider-azure-managedidentity provider-azure-authorization
endif
AZURE_BINDING_KINDS := secrets.keyvault.azure.m.upbound.io userassignedidentities.managedidentity.azure.m.upbound.io roleassignments.authorization.azure.m.upbound.io
AZURE_APPS_TF      := ../azure/apps

.PHONY: azure-provider azure-verify azure-verify-delete azure-apps azure-app-cleaner azure-apps-clean

azure-provider:
	$(KCTL) apply -f ../../crossplane/providers/azure/runtime-config.yaml
	$(KCTL) apply -f ../../crossplane/providers/azure/providers.yaml
	$(if $(filter 1,$(DATABASE)),$(KCTL) apply -f ../../crossplane/providers/azure/database.yaml)
	$(if $(filter 1,$(DATABASE)),$(KCTL) apply -f ../../crossplane/providers/azure/binding.yaml)
	$(KCTL) wait provider.pkg.crossplane.io/provider-family-azure $(addprefix provider.pkg.crossplane.io/,$(AZURE_SUBPROVIDERS)) --for=condition=Healthy=True --timeout=600s
	$(KCTL) apply -f ../../crossplane/providers/azure/mrap.yaml
	$(if $(filter 1,$(DATABASE)),$(KCTL) apply -f ../../crossplane/providers/azure/mrap-database.yaml)
	$(if $(filter 1,$(DATABASE)),$(KCTL) apply -f ../../crossplane/providers/azure/mrap-binding.yaml)
	$(call wait_provider_pod,provider-family-azure)
	for p in $(AZURE_SUBPROVIDERS); do until $(KCTL) -n crossplane-system get pod -l pkg.crossplane.io/provider=$$p -o name | grep -q .; do sleep 2; done; $(KCTL) -n crossplane-system wait pod -l pkg.crossplane.io/provider=$$p --for=condition=Ready --timeout=600s || exit 1; done
	$(call wait_config_settled,clusterproviderconfig.azure.m.upbound.io/azure)
	@client=$$(terraform -chdir=$(AZURE_AUTH_TF) output -raw client_id) && tenant=$$(terraform -chdir=$(AZURE_AUTH_TF) output -raw tenant_id) && sub=$$(terraform -chdir=$(AZURE_AUTH_TF) output -raw subscription_id) && test -n "$$client" && test -n "$$tenant" && test -n "$$sub" && sed -e "s|__AZURE_CLIENT_ID__|$$client|" -e "s|__AZURE_TENANT_ID__|$$tenant|" -e "s|__AZURE_SUBSCRIPTION_ID__|$$sub|" ../../crossplane/providers/azure/cluster-provider-config.yaml | $(KCTL) apply -f -
	@sub=$$(terraform -chdir=$(AZURE_AUTH_TF) output -raw subscription_id) && kv=$$(terraform -chdir=$(AZURE_AUTH_TF) output -raw key_vault_id) && test -n "$$sub" && test -n "$$kv" && sed -e "s|__AZURE_SUBSCRIPTION_ID__|$$sub|" -e "s|__AZURE_KEY_VAULT_ID__|$$kv|" ../../crossplane/providers/azure/platform-azure-subscription.yaml | $(KCTL) apply -f -

azure-verify:
	$(KCTL) apply -f ../../crossplane/verify/azure-resource-group.yaml
	$(KCTL) -n idp-verify wait resourcegroup.azure.m.upbound.io/verify --for=condition=Ready --timeout=300s
	$(KCTL) -n idp-verify get resourcegroup.azure.m.upbound.io/verify

azure-verify-delete:
	$(KCTL) -n idp-verify delete resourcegroup.azure.m.upbound.io/verify --wait

# ADR-0022: the per-session web values (environment, cache registry, runtime
# identity) for xwebservice-azure, from bootstrap/azure/apps outputs. Run after
# terraform apply of that module, and azure-apps-clean before destroying it.
# The cache registry holds everything it pulled, so destroying it leaves
# nothing behind, unlike the ECR pull-through cache on AWS.
# Tries of 5 seconds each for the release checker's first reading.
AZURE_READING_TRIES ?= 36

azure-apps:
	@env=$$(terraform -chdir=$(AZURE_APPS_TF) output -raw environment_id) && reg=$$(terraform -chdir=$(AZURE_APPS_TF) output -raw cache_registry) && id=$$(terraform -chdir=$(AZURE_APPS_TF) output -raw runtime_identity_id) && test -n "$$env" && test -n "$$reg" && test -n "$$id" && sed -e "s|__ENVIRONMENT_ID__|$$env|" -e "s|__CACHE_REGISTRY__|$$reg|" -e "s|__RUNTIME_IDENTITY_ID__|$$id|" ../../crossplane/providers/azure/platform-azure-apps.yaml | $(KCTL) apply -f -
	@# The readiness checker. Its state object is created once and never applied
	@# over, because the checker owns the data.
	@client=$$(terraform -chdir=$(AZURE_AUTH_TF) output -raw release_checker_client_id) && tenant=$$(terraform -chdir=$(AZURE_AUTH_TF) output -raw tenant_id) && sub=$$(terraform -chdir=$(AZURE_AUTH_TF) output -raw subscription_id) && test -n "$$client" && test -n "$$tenant" && test -n "$$sub" && \
	$(KCTL) create namespace azure-release-checker --dry-run=client -o yaml | $(KCTL) apply -f - && \
	$(KCTL) -n azure-release-checker create configmap azure-release-checker-ids --from-literal=AZURE_CLIENT_ID=$$client --from-literal=AZURE_TENANT_ID=$$tenant --from-literal=AZURE_SUBSCRIPTION_ID=$$sub --from-literal=AZURE_RESOURCE_GROUP=rg-idp-platform-us-east-apps --dry-run=client -o yaml | $(KCTL) apply -f -
	$(KCTL) get environmentconfig azure-release-state >/dev/null 2>&1 || $(KCTL) create -f ../../platform/azure-release-checker/state.yaml
	$(KCTL) apply -k ../../platform/azure-release-checker
	@# Restarted every time, because the pod reads its IDs only at start. Then
	@# wait for a result written after the restart. An unchanged one is written
	@# again within 75 seconds.
	$(KCTL) -n azure-release-checker rollout restart deployment/azure-release-checker
	$(KCTL) -n azure-release-checker rollout status deployment/azure-release-checker --timeout=180s
	@seen() { $(KCTL) get environmentconfig azure-release-state -o jsonpath='{.data.azureReleases.observedAt}'; }; \
	before=$$(seen) || exit 1; i=0; \
	while [ $$i -lt $(AZURE_READING_TRIES) ]; do \
		now=$$(seen) || now=; \
		if [ -n "$$now" ] && [ "$$now" != "$$before" ]; then echo "release checker: fresh reading at $$now"; exit 0; fi; \
		i=$$((i + 1)); sleep 5; \
	done; \
	echo "release checker: no fresh reading, so every Azure release reads Unknown. A new role can take minutes to apply; run make azure-apps again."; \
	$(KCTL) -n azure-release-checker logs deployment/azure-release-checker --tail=5; exit 1

# ADR-0022 amendment of 2026-12-26: deletes an app whose first create failed, so
# the provider can create it again. Its own target, because it needs an identity
# that may delete container apps. Without it such an app needs the runbook.
azure-app-cleaner:
	@client=$$(terraform -chdir=$(AZURE_AUTH_TF) output -raw app_cleaner_client_id) && tenant=$$(terraform -chdir=$(AZURE_AUTH_TF) output -raw tenant_id) && sub=$$(terraform -chdir=$(AZURE_AUTH_TF) output -raw subscription_id) && test -n "$$client" && test -n "$$tenant" && test -n "$$sub" && \
	$(KCTL) create namespace azure-app-cleaner --dry-run=client -o yaml | $(KCTL) apply -f - && \
	$(KCTL) -n azure-app-cleaner create configmap azure-app-cleaner-ids --from-literal=AZURE_CLIENT_ID=$$client --from-literal=AZURE_TENANT_ID=$$tenant --from-literal=AZURE_SUBSCRIPTION_ID=$$sub --from-literal=AZURE_RESOURCE_GROUP=rg-idp-platform-us-east-apps --dry-run=client -o yaml | $(KCTL) apply -f -
	$(KCTL) -n azure-app-cleaner create configmap cleaner-script --from-file=../../platform/azure-app-cleaner/cleaner.py --from-file=../../platform/azure-release-checker/checker.py --dry-run=client -o yaml | $(KCTL) apply -f -
	$(KCTL) get environmentconfig azure-cleaner-state >/dev/null 2>&1 || $(KCTL) create -f ../../platform/azure-app-cleaner/state.yaml
	$(KCTL) apply -f ../../platform/azure-app-cleaner/cleaner.yaml
	$(KCTL) -n azure-app-cleaner rollout restart deployment/azure-app-cleaner
	$(KCTL) -n azure-app-cleaner rollout status deployment/azure-app-cleaner --timeout=180s
	@seen() { $(KCTL) get environmentconfig azure-cleaner-state -o jsonpath='{.data.azureCleanups.observedAt}'; }; \
	before=$$(seen) || exit 1; i=0; \
	while [ $$i -lt $(AZURE_READING_TRIES) ]; do \
		now=$$(seen) || now=; \
		if [ -n "$$now" ] && [ "$$now" != "$$before" ]; then echo "app cleaner: fresh round at $$now"; exit 0; fi; \
		i=$$((i + 1)); sleep 5; \
	done; \
	echo "app cleaner: no finished round. A new role can take minutes to apply; run make azure-app-cleaner again."; \
	$(KCTL) -n azure-app-cleaner logs deployment/azure-app-cleaner --tail=5; exit 1

azure-apps-clean:
	-$(KCTL) delete -f ../../platform/azure-app-cleaner/cleaner.yaml --ignore-not-found
	-$(KCTL) delete environmentconfig azure-cleaner-state --ignore-not-found
	-$(KCTL) delete environmentconfig platform-azure-apps --ignore-not-found
	-$(KCTL) delete -k ../../platform/azure-release-checker --ignore-not-found
	-$(KCTL) delete environmentconfig azure-release-state --ignore-not-found

# Sub-providers installed for the current phase; must match providers.yaml.
GCP_SUBPROVIDERS := provider-gcp-cloudrun provider-gcp-sql
GCP_BINDING_KINDS := secrets.secretmanager.gcp.m.upbound.io secretversions.secretmanager.gcp.m.upbound.io secretiammembers.secretmanager.gcp.m.upbound.io serviceaccounts.cloudplatform.gcp.m.upbound.io
ifeq ($(DATABASE),1)
GCP_SUBPROVIDERS += provider-gcp-secretmanager provider-gcp-cloudplatform
endif

.PHONY: gcp-provider gcp-adc gcp-verify gcp-verify-delete gcp-database-remove

# ADR-0001: the external_account config holds no key material, so it is a
# ConfigMap, generated from crossplane-auth outputs and never committed. The
# project ID EnvironmentConfig is applied here too, outside Argo (ADR-0003).
gcp-adc:
	@terraform -chdir=$(GCP_AUTH_TF) output -raw credential_config > /dev/null
	terraform -chdir=$(GCP_AUTH_TF) output -raw credential_config | $(KCTL) -n crossplane-system create configmap idp-gcp-adc --from-file=credential-config.json=/dev/stdin --dry-run=client -o yaml | $(KCTL) apply -f -
	@project=$$(terraform -chdir=$(GCP_AUTH_TF) output -raw project_id) && test -n "$$project" && sed "s|__GCP_PROJECT_ID__|$$project|" ../../crossplane/providers/gcp/platform-gcp-project.yaml | $(KCTL) apply -f -

gcp-provider: gcp-adc
	$(KCTL) apply -f ../../crossplane/providers/gcp/runtime-config.yaml
	$(KCTL) apply -f ../../crossplane/providers/gcp/providers.yaml
	$(if $(filter 1,$(DATABASE)),$(KCTL) apply -f ../../crossplane/providers/gcp/binding.yaml)
	$(KCTL) wait provider.pkg.crossplane.io/provider-family-gcp $(addprefix provider.pkg.crossplane.io/,$(GCP_SUBPROVIDERS)) --for=condition=Healthy=True --timeout=600s
	$(KCTL) apply -f ../../crossplane/providers/gcp/mrap.yaml
	$(if $(filter 1,$(DATABASE)),$(KCTL) apply -f ../../crossplane/providers/gcp/mrap-binding.yaml)
	for p in $(GCP_SUBPROVIDERS); do until $(KCTL) -n crossplane-system get pod -l pkg.crossplane.io/provider=$$p -o name | grep -q .; do sleep 2; done; $(KCTL) -n crossplane-system wait pod -l pkg.crossplane.io/provider=$$p --for=condition=Ready --timeout=600s || exit 1; done
	$(call wait_config_settled,clusterproviderconfig.gcp.m.upbound.io/gcp)
	@project=$$(terraform -chdir=$(GCP_AUTH_TF) output -raw project_id) && test -n "$$project" && sed "s|__GCP_PROJECT_ID__|$$project|" ../../crossplane/providers/gcp/cluster-provider-config.yaml | $(KCTL) apply -f -

# GCP's sql provider is always installed, so only the binding set comes off.
gcp-database-remove:
	$(call refuse_if_managed,$(GCP_BINDING_KINDS),secret or app identity)
	$(KCTL) delete -f ../../crossplane/providers/gcp/mrap-binding.yaml --ignore-not-found
	$(KCTL) delete -f ../../crossplane/providers/gcp/binding.yaml --ignore-not-found

# The verify sub-provider is installed here and removed by gcp-verify-delete,
# so it never stays in the memory budget (crossplane/providers/gcp/verify.yaml).
gcp-verify:
	$(KCTL) apply -f ../../crossplane/providers/gcp/verify.yaml
	$(KCTL) wait provider.pkg.crossplane.io/provider-gcp-storage --for=condition=Healthy=True --timeout=600s
	$(KCTL) apply -f ../../crossplane/providers/gcp/mrap-verify.yaml
	$(call wait_provider_pod,provider-gcp-storage)
	@# The CRD and a Ready pod can precede the provider's conversion webhook
	@# (a 502 on the first apply, seen on GCP), so wait until a server dry run passes.
	@bucket=$$(terraform -chdir=$(GCP_AUTH_TF) output -raw verify_bucket_name) && test -n "$$bucket" && \
	until sed "s|__VERIFY_BUCKET_NAME__|$$bucket|" ../../crossplane/verify/gcp-bucket.yaml | $(KCTL) apply --dry-run=server -f - >/dev/null 2>&1; do sleep 3; done && \
	sed "s|__VERIFY_BUCKET_NAME__|$$bucket|" ../../crossplane/verify/gcp-bucket.yaml | $(KCTL) apply -f -
	$(KCTL) -n idp-verify wait bucket.storage.gcp.m.upbound.io/verify --for=condition=Ready --timeout=300s
	$(KCTL) -n idp-verify get bucket.storage.gcp.m.upbound.io/verify

gcp-verify-delete:
	$(KCTL) -n idp-verify delete bucket.storage.gcp.m.upbound.io/verify --wait
	$(KCTL) delete -f ../../crossplane/providers/gcp/mrap-verify.yaml --ignore-not-found
	$(KCTL) delete -f ../../crossplane/providers/gcp/verify.yaml --ignore-not-found

.PHONY: functions platform-apis

functions:
	$(KCTL) apply -f ../../crossplane/functions/functions.yaml
	$(KCTL) wait function.pkg.crossplane.io --all --for=condition=Healthy=True --timeout=600s

platform-apis:
	$(KCTL) apply -f ../../crossplane/environment/platform-regions.yaml
	$(KCTL) apply -f ../../crossplane/xrds/
	$(KCTL) wait xrd --all --for=condition=Established=True --timeout=300s
	$(KCTL) apply -f ../../crossplane/compositions/

ARGOCD_CHART_VERSION := 10.9.2

.PHONY: argocd-install argocd-repo argocd-root

argocd-install:
	helm repo add argo https://argoproj.github.io/argo-helm --force-update
	helm upgrade --install argocd argo/argo-cd --version $(ARGOCD_CHART_VERSION) --namespace argocd --create-namespace --kubeconfig $(KUBECONFIG) --kube-context idp-k3s --values argocd/values.yaml --wait

# ADR-0018: the repository is public, so Argo reads it over anonymous HTTPS
# and holds no repository credential. This target only removes the retired
# deploy key Secret from a cluster bootstrapped before the switch.
argocd-repo:
	$(KCTL) -n argocd delete secret repo-idp-platform --ignore-not-found

argocd-root:
	$(KCTL) apply -f ../../argocd/projects/
	$(KCTL) apply -f ../../argocd/app-of-apps.yaml

KYVERNO_CHART_VERSION := 3.9.1

.PHONY: kyverno-install

# Phase 5: Kyverno enforces the ValidatingPolicies in policies/, which Argo
# syncs through the platform-policies Application. The chart pins Kyverno
# v1.19.1, the same version as the CLI that tests the policies in CI. Its
# supported Kubernetes range ends at 1.35 and K3s here is 1.36; the policies
# are proven live on this cluster rather than assumed to work (ADR-0023).
kyverno-install:
	helm repo add kyverno https://kyverno.github.io/kyverno/ --force-update
	helm upgrade --install kyverno kyverno/kyverno --version $(KYVERNO_CHART_VERSION) --namespace kyverno --create-namespace --kubeconfig $(KUBECONFIG) --kube-context idp-k3s --values kyverno/values.yaml --wait --timeout 10m

BACKSTAGE_CHART_VERSION := 2.10.2
BACKSTAGE_OAUTH_ID      := $(HOME)/.config/idp-platform/github-oauth-client-id
BACKSTAGE_OAUTH_SECRET  := $(HOME)/.config/idp-platform/github-oauth-client-secret
GITHUB_APP_DIR          := $(HOME)/.config/idp-platform
GITHUB_APP_FILES        := $(foreach a,gitops scaffolder,$(foreach f,app-id client-id client-secret pem,$(GITHUB_APP_DIR)/github-app-$(a).$(f)))
BACKSTAGE_APP           := ../../backstage/app
BACKSTAGE_IMAGE_TAG     := $(shell git rev-parse --short HEAD:backstage/app 2>/dev/null)
BACKSTAGE_IMAGE_TAR     := $(HOME)/.cache/idp-platform/idp-backstage-$(BACKSTAGE_IMAGE_TAG).tar
NODE22                  := $(shell brew --prefix node@22 2>/dev/null)/bin

.PHONY: backstage-github-apps backstage-oauth backstage-build backstage-image backstage-install

# ADR-0024: the two GitHub Apps Backstage mints one-hour installation tokens
# from (gitops on jordann6/idp-platform, scaffolder on idp-platform-apps),
# loaded from the Mac and never committed. Every file must exist and be mode
# 600. The PAT Secret from ADR-0019 is deleted, because Backstage falls back
# to a configured token silently when no App matches.
backstage-github-apps:
	@for f in $(GITHUB_APP_FILES); do test -s $$f || { echo "Missing $$f. See ADR-0024."; exit 1; }; m=$$(stat -f %Lp $$f 2>/dev/null || stat -c %a $$f); test "$$m" = 600 || { echo "$$f is mode $$m, not 600. See ADR-0024."; exit 1; }; done
	$(KCTL) create namespace backstage --dry-run=client -o yaml | $(KCTL) apply -f -
	$(KCTL) -n backstage create secret generic backstage-github-apps \
		--from-file=GITHUB_APP_GITOPS_ID=$(GITHUB_APP_DIR)/github-app-gitops.app-id \
		--from-file=GITHUB_APP_GITOPS_CLIENT_ID=$(GITHUB_APP_DIR)/github-app-gitops.client-id \
		--from-file=GITHUB_APP_GITOPS_CLIENT_SECRET=$(GITHUB_APP_DIR)/github-app-gitops.client-secret \
		--from-file=GITHUB_APP_GITOPS_PRIVATE_KEY=$(GITHUB_APP_DIR)/github-app-gitops.pem \
		--from-file=GITHUB_APP_SCAFFOLDER_ID=$(GITHUB_APP_DIR)/github-app-scaffolder.app-id \
		--from-file=GITHUB_APP_SCAFFOLDER_CLIENT_ID=$(GITHUB_APP_DIR)/github-app-scaffolder.client-id \
		--from-file=GITHUB_APP_SCAFFOLDER_CLIENT_SECRET=$(GITHUB_APP_DIR)/github-app-scaffolder.client-secret \
		--from-file=GITHUB_APP_SCAFFOLDER_PRIVATE_KEY=$(GITHUB_APP_DIR)/github-app-scaffolder.pem \
		--dry-run=client -o yaml | $(KCTL) apply -f -
	$(KCTL) -n backstage delete secret backstage-github --ignore-not-found

# ADR-0024: hand the publish role ARN to scaffolded repositories as an
# organization Actions variable, read from Terraform outputs, so the account
# ID never enters git or any public skeleton. Needs the admin:org gh scope.
.PHONY: ci-publish
ci-publish:
	@arn=$$(terraform -chdir=$(PUBLISH_TF) output -raw role_arn) && test -n "$$arn" && gh variable set IDP_CI_PUBLISH_ROLE_ARN --org $(APPS_ORG) --visibility all --body "$$arn"
	@gh api orgs/$(APPS_ORG)/actions/variables/IDP_CI_PUBLISH_ROLE_ARN --jq '"\(.name) visibility=\(.visibility) role=\(.value | split("/") | last)"'

# ADR-0024: the image half of a scaffolded service's teardown. The publish
# role holds no delete, so this uses the local AWS credential. --force
# removes the images with the repository.
.PHONY: ecr-public-clean
ecr-public-clean:
	@echo "$(SERVICE)" | grep -Eq '^team-[a-z0-9-]+\.[a-z]([a-z0-9-]*[a-z0-9])?$$' || { echo "usage: make ecr-public-clean SERVICE=<team>.<name>"; exit 1; }
	aws ecr-public delete-repository --region us-east-1 --repository-name $(APPS_ORG)/$(SERVICE) --force --query 'repository.repositoryName' --output text

# ADR-0019: the GitHub OAuth app's credentials for sign-in, loaded from the
# Mac. The secret never enters git.
backstage-oauth:
	@test -s $(BACKSTAGE_OAUTH_ID) && test -s $(BACKSTAGE_OAUTH_SECRET) || (echo "Missing $(BACKSTAGE_OAUTH_ID) or $(BACKSTAGE_OAUTH_SECRET). See ADR-0019." && exit 1)
	$(KCTL) create namespace backstage --dry-run=client -o yaml | $(KCTL) apply -f -
	$(KCTL) -n backstage create secret generic backstage-github-oauth --from-file=AUTH_GITHUB_CLIENT_ID=$(BACKSTAGE_OAUTH_ID) --from-file=AUTH_GITHUB_CLIENT_SECRET=$(BACKSTAGE_OAUTH_SECRET) --dry-run=client -o yaml | $(KCTL) apply -f -

# ADR-0019: build the platform's Backstage image from the committed app, tagged
# with the app's git tree hash so the tag changes exactly when the code does.
# Builds on the Mac (arm64, for the t4g instance) and saves the image to a tar
# for backstage-image, which carries it to the instance through the transfer
# bucket (ADR-0027). Needs Node 22 (brew install node@22) and Docker.
backstage-build:
	@test -n "$(BACKSTAGE_IMAGE_TAG)" || (echo "backstage/app is not committed, so there is no image tag. Commit it first." && exit 1)
	@test -z "$$(git status --porcelain -- $(BACKSTAGE_APP))" || (echo "backstage/app has uncommitted changes; the tag would not match the image." && exit 1)
	cd $(BACKSTAGE_APP) && PATH=$(NODE22):$$PATH COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack yarn install --immutable
	cd $(BACKSTAGE_APP) && PATH=$(NODE22):$$PATH corepack yarn tsc
	cd $(BACKSTAGE_APP) && PATH=$(NODE22):$$PATH corepack yarn build:backend
	cd $(BACKSTAGE_APP) && docker build --platform linux/arm64 -f packages/backend/Dockerfile -t idp-backstage:$(BACKSTAGE_IMAGE_TAG) .
	mkdir -p $(dir $(BACKSTAGE_IMAGE_TAR))
	docker save -o $(BACKSTAGE_IMAGE_TAR) idp-backstage:$(BACKSTAGE_IMAGE_TAG)

# Import the saved image straight into K3s's containerd, so the chart runs it
# with pullPolicy Never and no registry or pull credential is involved.
backstage-image:
	@test -s $(BACKSTAGE_IMAGE_TAR) || (echo "Missing $(BACKSTAGE_IMAGE_TAR). Run make backstage-build first." && exit 1)
	cd ansible && ansible-playbook backstage-image.yml -e image_tar=$(BACKSTAGE_IMAGE_TAR) $(CP_VARS)

backstage-install:
	helm repo add backstage https://backstage.github.io/charts --force-update
	@test -n "$(BACKSTAGE_IMAGE_TAG)" || (echo "backstage/app is not committed, so there is no image tag. Commit it first." && exit 1)
	helm upgrade --install backstage backstage/backstage --version $(BACKSTAGE_CHART_VERSION) --namespace backstage --create-namespace --kubeconfig $(KUBECONFIG) --kube-context idp-k3s --values backstage/values.yaml --set backstage.image.tag=$(BACKSTAGE_IMAGE_TAG) --wait --timeout 10m

# The status API (ADR-0031), carried to the instance like the Backstage image
# and tagged with the git tree hash of its folder. Order for a session:
# status-api-build, then with the tunnel up status-api-image and, once Argo CD,
# the team apps and Backstage are there, status-api-install.
STATUS_API           := ../../status-api
STATUS_API_IMAGE_TAG := $(shell git rev-parse --short HEAD:status-api 2>/dev/null)
STATUS_API_IMAGE_TAR := $(HOME)/.cache/idp-platform/idp-status-api-$(STATUS_API_IMAGE_TAG).tar

.PHONY: status-api-committed status-api-build status-api-image status-api-install status-api-remove

status-api-committed:
	@test -n "$(STATUS_API_IMAGE_TAG)" || (echo "status-api is not committed, so there is no image tag. Commit it first." && exit 1)
	@test -z "$$(git status --porcelain -- $(STATUS_API))" || (echo "status-api has uncommitted changes; the tag would not match the image." && exit 1)

status-api-build: status-api-committed
	docker build --platform linux/arm64 -t idp-status-api:$(STATUS_API_IMAGE_TAG) $(STATUS_API)
	mkdir -p $(dir $(STATUS_API_IMAGE_TAR))
	docker save -o $(STATUS_API_IMAGE_TAR) idp-status-api:$(STATUS_API_IMAGE_TAG)

status-api-image: status-api-committed
	@test -s $(STATUS_API_IMAGE_TAR) || (echo "Missing $(STATUS_API_IMAGE_TAR). Run make status-api-build first." && exit 1)
	cd ansible && ansible-playbook backstage-image.yml -e image_tar=$(STATUS_API_IMAGE_TAR) $(CP_VARS)

# The GCP project ID has no fixed shape, so the API is told to mask it. It is
# read here and never committed.
status-api-install: status-api-committed
	@project=$$(terraform -chdir=$(GCP_AUTH_TF) output -raw project_id) && test -n "$$project" && \
	KUBECTL="$(KCTL)" IMAGE=idp-status-api:$(STATUS_API_IMAGE_TAG) MASK_LITERALS="$$project" $(STATUS_API)/scripts/install.sh

status-api-remove:
	KUBECTL="$(KCTL)" $(STATUS_API)/scripts/remove.sh
