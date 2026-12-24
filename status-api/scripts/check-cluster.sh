#!/bin/bash
# Runs the status API image from its real manifests on a throwaway kind
# cluster holding recorded objects for three teams (ADR-0031), and proves with
# real Kubernetes RBAC and TokenReview that
#   1. no account of the status API can read a Secret, its own team's included
#   2. a team's reader sees only its own namespace and its own Application
#   3. the API's account can act as status-reader and as nobody else
#   4. the routes answer 200, 401, 403 and 404 as the contract says
#   5. the process stays under its memory limit under load
# The custom resource definitions are stand-ins that accept anything, because
# only their names matter to RBAC. Deletes the cluster it made on exit.
#
# Needs kind, kubectl, docker, node and jq.
set -euo pipefail
cd "$(dirname "$0")/.."

work=$(mktemp -d)
cluster=status-api-$$
image=status-api:check-$$
export KUBECONFIG=$work/kubeconfig
status=0

# shellcheck disable=SC2317,SC2329  # run by the EXIT trap
cleanup() {
  [ -z "${forward:-}" ] || kill "$forward" 2> /dev/null || true
  kind delete cluster --name "$cluster" > /dev/null 2>&1 || true
  docker image rm "$image" > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

is() { # text expected actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: wanted $2, got $3"; status=1; fi
}
can() { kubectl auth can-i "$@" 2> /dev/null || true; }

docker build -q -t "$image" . > /dev/null
kind create cluster --name "$cluster" --wait 90s > /dev/null 2>&1
kind load docker-image "$image" --name "$cluster" > /dev/null 2>&1

crd() { # group version plural kind scope
  cat << YAML
---
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: $3.$1
  annotations: {api-approved.kubernetes.io: unapproved}
spec:
  group: $1
  scope: $5
  names: {plural: $3, kind: $4}
  versions:
    - name: $2
      served: true
      storage: true
      schema: {openAPIV3Schema: {type: object, x-kubernetes-preserve-unknown-fields: true}}
YAML
}
{
  crd platform.jordandesigns.io v1alpha1 webservices WebService Namespaced
  crd ecs.aws.m.upbound.io v1beta1 services Service Namespaced
  crd ecs.aws.m.upbound.io v1beta1 taskdefinitions TaskDefinition Namespaced
  crd cloudrun.gcp.m.upbound.io v1beta1 v2services V2Service Namespaced
  crd containerapp.azure.m.upbound.io v1beta1 containerapps ContainerApp Namespaced
  crd argoproj.io v1alpha1 applications Application Namespaced
  crd apiextensions.crossplane.io v1beta1 environmentconfigs EnvironmentConfig Cluster
} | kubectl apply -f - > /dev/null
kubectl wait --for condition=Established crd --all --timeout 60s > /dev/null

for ns in team-demo team-data team-ops argocd crossplane-system backstage; do kubectl create namespace "$ns" > /dev/null; done
for ns in team-demo team-data team-ops; do
  kubectl -n "$ns" create secret generic connection --from-literal=password=canary-value-7f3a > /dev/null
done
# Stand-ins for the controllers, from the image every kind node already has.
pause=$(docker exec "$cluster-control-plane" crictl images -o json | jq -r '[.images[].repoTags[] | select(contains("/pause:"))][0]')
for d in crossplane provider-aws-ecs-0a1b2c3d4e5f provider-gcp-cloudrun-0a1b2c3d4e5f provider-azure-containerapp-0a1b2c3d4e5f; do
  kubectl -n crossplane-system create deployment "$d" --image "$pause" > /dev/null
done

node scripts/cluster-objects.mjs aws-released gcp-failed azure-released | kubectl apply -f - > /dev/null
kubectl apply -f manifests/teams > /dev/null
sed "s#image: public.ecr.aws/.*#image: $image#" manifests/status-api.yaml | kubectl apply -f - > /dev/null
kubectl -n crossplane-system wait --for condition=Available deployment --all --timeout 90s > /dev/null
kubectl -n status-api rollout status deployment/status-api --timeout 90s > /dev/null \
  || { kubectl -n status-api describe pod | tail -n 20; kubectl -n status-api logs deployment/status-api; exit 1; }

echo "--- RBAC"
for team in team-demo team-data team-ops; do
  reader=system:serviceaccount:$team:status-reader
  is "$team reader reads its own services" yes "$(can list webservices.platform.jordandesigns.io -n "$team" --as "$reader")"
  for ns in team-demo team-data team-ops argocd crossplane-system status-api kube-system; do
    for verb in get list watch; do
      is "$team reader cannot $verb Secrets in $ns" no "$(can $verb secrets -n $ns --as "$reader")"
    done
  done
  got=$(kubectl -n "$team" get secret connection --as "$reader" -o yaml 2>&1 || true)
  is "$team reader is refused the real Secret" 1 "$(grep -c Forbidden <<< "$got")"
  is "$team caller cannot read its own services" no "$(can list webservices.platform.jordandesigns.io -n "$team" --as "system:serviceaccount:$team:status-caller")"
  is "$team caller cannot read Secrets" no "$(can get secrets -n "$team" --as "system:serviceaccount:$team:status-caller")"
  for other in team-demo team-data team-ops; do
    want=no; [ "$other" != "$team" ] || want=yes
    is "$team reader on services of $other" $want "$(can get webservices.platform.jordandesigns.io -n $other --as "$reader")"
    is "$team reader on the Application of $other" $want "$(can get applications.argoproj.io/$other -n argocd --as "$reader")"
  done
done
own=system:serviceaccount:status-api:status-api
is "the API cannot read Secrets anywhere" no "$(can get secrets -A --as $own)"
is "the API cannot read services as itself" no "$(can list webservices.platform.jordandesigns.io -n team-demo --as $own)"
is "the API may act as status-reader" yes "$(can impersonate serviceaccounts/status-reader -n team-demo --as $own)"
is "the API may not act as another account" no "$(can impersonate serviceaccounts/default -n team-demo --as $own)"
is "the API may not act as a user" no "$(can impersonate users --as $own)"
is "the API may not act as a group" no "$(can impersonate groups --as $own)"

echo "--- routes"
kubectl -n status-api port-forward deployment/status-api 0:8080 > "$work/forward" 2>&1 &
forward=$!
until grep -q 'Forwarding from 127' "$work/forward"; do sleep 0.2; done
base=http://127.0.0.1:$(sed -n 's/.*127.0.0.1:\([0-9]*\).*/\1/p' "$work/forward" | head -n 1)
audience=status.platform.jordandesigns.io
token() { kubectl -n "$1" create token "${2:-status-caller}" ${3+--audience "$3"}; }
code() { curl -s -o "$work/body" -w '%{http_code}' "$@"; }

demo=$(token team-demo status-caller $audience)
data=$(token team-data status-caller $audience)
ops=$(token team-ops status-caller $audience)
is "health" 200 "$(code "$base/healthz")"
is "no token" 401 "$(code "$base/v1/teams/team-demo/services")"
is "a token that is not one" 401 "$(code -H 'Authorization: Bearer x.y.z' "$base/v1/teams/team-demo/services")"
is "a token for the Kubernetes API" 401 "$(code -H "Authorization: Bearer $(token team-demo)" "$base/v1/teams/team-demo/services")"
is "another account of the team" 403 "$(code -H "Authorization: Bearer $(token team-demo default $audience)" "$base/v1/teams/team-demo/services")"
is "another team" 403 "$(code -H "Authorization: Bearer $demo" -H 'X-Team: team-data' "$base/v1/teams/team-data/services?team=team-demo")"
is "a team that does not exist" 403 "$(code -H "Authorization: Bearer $demo" "$base/v1/teams/team-none/services")"
is "an unknown service" 404 "$(code -H "Authorization: Bearer $demo" "$base/v1/teams/team-demo/services/none")"
ask() { # team token wanted-state
  is "$1 item" 200 "$(code -H "Authorization: Bearer $2" "$base/v1/teams/$1/services/web-a")"
  is "$1 release" "$3" "$(jq -r '"\(.release.state) \(.release.confirmation) \(.signals.gitops.state) \(.signals.health.state)"' "$work/body")"
  is "$1 list" 200 "$(code -H "Authorization: Bearer $2" "$base/v1/teams/$1/services")"
  is "$1 list has no Secret value" 0 "$(grep -c canary "$work/body" || true)"
}
ask team-demo "$demo" "released ready ok ok"
ask team-data "$data" "failed none ok ok"
ask team-ops "$ops" "released ready ok ok"

echo "--- memory"
seq 600 | xargs -P 8 -I{} curl -s -o /dev/null -H "Authorization: Bearer $demo" "$base/v1/teams/team-demo/services"
pid=$(docker exec "$cluster-control-plane" sh -c 'crictl inspect $(crictl ps -q --name status-api) | grep -m1 "\"pid\"" | tr -dc 0-9')
# shellcheck disable=SC2016  # expands on the node
read -r now peak file <<< "$(docker exec "$cluster-control-plane" sh -c '
  d=/sys/fs/cgroup$(cut -d: -f3 /proc/'"$pid"'/cgroup); [ -f "$d/memory.current" ] || d=$(dirname "$(grep -lx '"$pid"' $(find /sys/fs/cgroup -name cgroup.procs) | head -n 1)")
  echo $(cat $d/memory.current) $(cat $d/memory.peak) $(sed -n "s/^inactive_file //p" $d/memory.stat)')"
echo "after 600 list requests, 8 at a time: working set $(((now - file) / 1048576)) MiB, peak $((peak / 1048576)) MiB, limit 128 MiB"
is "restarts" 0 "$(kubectl -n status-api get pod -o jsonpath='{.items[0].status.containerStatuses[0].restartCount}')"
[ "$peak" -lt 134217728 ] || { echo "FAIL memory"; status=1; }

[ $status = 0 ] && echo "status API cluster check passed"
exit $status
