#!/bin/bash
# Runs the status API image from its real manifests on a throwaway kind
# cluster holding recorded objects for three teams (ADR-0031), and proves with
# real Kubernetes RBAC and TokenReview that
#   1. no account of the status API can read a Secret, its own team's included
#   2. a team's reader sees only its own namespace and its own Application
#   3. the API's account can act as status-reader and as nobody else
#   4. the routes answer 200, 401, 403 and 404 as the contract says
#   5. the NetworkPolicy lets in Backstage only and lets out to the API only
#   6. a flood of large lists gets 200 or 429 and nothing else, a flood of
#      forged tokens, a new name in each one included, does not shut out a real
#      one, and the pod's own cgroup stays under its limit with no restart and
#      no OOM kill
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
  crd elbv2.aws.m.upbound.io v1beta1 lbtargetgroups LBTargetGroup Namespaced
  crd elbv2.aws.m.upbound.io v1beta1 lblistenerrules LBListenerRule Namespaced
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
kubectl -n crossplane-system wait --for condition=Available deployment --all --timeout 90s > /dev/null
# The addresses of this cluster in place of the platform's.
service_ip=$(kubectl -n default get service kubernetes -o jsonpath='{.spec.clusterIP}')
node_ip=$(kubectl get node -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')
echo "--- install, twice"
install() { KUBECTL=kubectl IMAGE=$image SERVICE_CIDR=$service_ip/32 NODE_CIDR=$node_ip/32 scripts/install.sh; }
if KUBECTL=kubectl IMAGE=$image scripts/install.sh > /dev/null 2>&1; then echo "FAIL installed with another cluster's address"; status=1; else echo "ok   another cluster's address is refused"; fi
install > /dev/null
install | grep -E '^(ok|FAIL)'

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

backstage=system:serviceaccount:backstage:backstage
is "Backstage may ask for a token of a status-caller" yes "$(can create serviceaccounts/status-caller --subresource=token -n team-demo --as $backstage)"
for account in status-reader default; do
  is "Backstage may not ask for a token of $account" no "$(can create serviceaccounts/$account --subresource=token -n team-demo --as $backstage)"
done
is "Backstage may not ask for the API's own token" no "$(can create serviceaccounts/status-api --subresource=token -n status-api --as $backstage)"
is "Backstage cannot read Secrets" no "$(can get secrets -A --as $backstage)"
is "the default account of the backstage namespace gets no token" no "$(can create serviceaccounts/status-caller --subresource=token -n team-demo --as system:serviceaccount:backstage:default)"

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

# A health path that AWS has not applied. The task definition stays the same.
health_path() { kubectl -n team-demo patch lbtargetgroups.elbv2.aws.m.upbound.io --type merge -p '{"spec":{"forProvider":{"healthCheck":{"path":"'"$1"'"}}}}' "$(kubectl -n team-demo get lbtargetgroups.elbv2.aws.m.upbound.io -o jsonpath='{.items[0].metadata.name}')" > /dev/null; }
health_path /new
ask team-demo "$demo" "rolling-out none ok ok"
health_path /
ask team-demo "$demo" "released ready ok ok"

echo "--- network"
busybox=busybox:1.37@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
probe() { # namespace url
  # Waits first, because a policy reaches a new pod a moment after it starts.
  kubectl -n "$1" run probe --restart Never --image "$busybox" --overrides '{"spec":{"securityContext":{"runAsNonRoot":true,"runAsUser":1000,"seccompProfile":{"type":"RuntimeDefault"}},"containers":[{"name":"p","image":"'"$busybox"'","command":["sh","-c","sleep 5; wget -q -T 4 -O /dev/null '"$2"' 2>/dev/null && echo open || echo closed"],"securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}}}]}}' > /dev/null
  kubectl -n "$1" wait --for jsonpath='{.status.phase}'=Succeeded pod/probe --timeout 60s > /dev/null || true
  kubectl -n "$1" logs probe
  kubectl -n "$1" delete pod probe --now > /dev/null 2>&1
}
pod=http://$(kubectl -n status-api get pod -l app.kubernetes.io/name=status-api -o jsonpath='{.items[0].status.podIP}'):8080/healthz
dns=http://$(kubectl -n kube-system get pod -l k8s-app=kube-dns -o jsonpath='{.items[0].status.podIP}'):9153/metrics
is "in from Backstage" open "$(probe backstage "$pod")"
is "in from another namespace" closed "$(probe team-demo "$pod")"
is "out to another pod, from a namespace with no policy" open "$(probe backstage "$dns")"
is "out to another pod, from status-api" closed "$(probe status-api "$dns")"

echo "--- load"
# shellcheck disable=SC2016  # JavaScript
kubectl -n team-demo get webservices.platform.jordandesigns.io web-a -o json | node -e '
  const s = JSON.parse(require("fs").readFileSync(0));
  const env = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`V${i}`, "x".repeat(1024)]));
  const items = Array.from({ length: 60 }, (_, i) => ({ ...s, metadata: { name: `svc-${i}`, namespace: "team-demo" }, spec: { ...s.spec, env } }));
  console.log(JSON.stringify({ apiVersion: "v1", kind: "List", items }))' | kubectl create -f - > /dev/null
code -H "Authorization: Bearer $demo" "$base/v1/teams/team-demo/services" > /dev/null
is "a list of 61 is cut at 50 and says so" "50 true" "$(jq -r '"\(.items | length) \(.truncated)"' "$work/body")"

# From the node, because a port-forward drops connections under load. Prints
# the count of each answer.
flood() { # requests parallel path token
  docker exec -i "$cluster-control-plane" sh -c "seq $1 | xargs -P $2 -I{} curl -s -m 40 -o /dev/null -w '%{http_code}\n' -H 'Authorization: Bearer $4' ${pod%/healthz}$3 | sort | uniq -c | awk '{printf \"%s=%s \", \$2, \$1}'"
}
container=$(kubectl -n status-api get pod -l app.kubernetes.io/name=status-api -o jsonpath='{.items[0].status.containerStatuses[0].containerID}')
container=${container#containerd://}
# The container's own cgroup, found by its ID. Memory the kernel cannot take
# back is what an OOM kill is about, so that is sampled during the load. The
# peak also counts file cache, which it can.
docker exec -d "$cluster-control-plane" sh -c "
  d=\$(find /sys/fs/cgroup -type d -name '*$container*' | head -n 1); echo \$d > /tmp/cgroup
  while [ -f \$d/memory.stat ]; do awk '/^(anon|kernel|sock) / {n += \$2} END {print n}' \$d/memory.stat >> /tmp/held; sleep 0.1; done"

for parallel in 8 40 120; do
  got=$(flood $((parallel * 5)) $parallel /v1/teams/team-demo/services "$demo")
  echo "     $parallel at a time: $got"
  is "only 200 and 429 at $parallel at a time" "" "$(tr ' ' '\n' <<< "$got" | grep -vE '^(200|429)=|^$' || true)"
done

# Well formed tokens with a bad signature, each with a name of its own.
# shellcheck disable=SC2016  # JavaScript
forged() { node -e 'const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url"); console.log(`${b({ alg: "RS256" })}.${b({ sub: process.argv[1], aud: ["'$audience'"], exp: Math.floor(Date.now() / 1000) + 3600 })}.x`)' "$1"; }
node_sh() { docker exec -i "$cluster-control-plane" sh -c "$1"; }
curl_status="curl -s -m 20 -o /dev/null -w '%{http_code}\\n'"
ops_url=${pod%/healthz}/v1/teams/team-ops/services
flood_with() { # parallel numbers-command header, where {} is the number
  docker exec -d "$cluster-control-plane" sh -c "$2 | xargs -P $1 -I{} $curl_status -H '$3' $ops_url > /tmp/forged"
  sleep 3
}
under() { # text, while a flood runs
  local before after real
  before=$(node_sh 'wc -l < /tmp/forged')
  real=$(flood 200 2 /v1/teams/team-ops/services "$ops")
  after=$(node_sh 'wc -l < /tmp/forged')
  echo "     $1: real callers got $real, while $((after - before)) forged requests were answered"
  is "the flood ran throughout" yes "$([ $((after - before)) -gt 200 ] && echo yes || echo no)"
  is "real callers all answered" "200=200" "${real% }"
}
stop_flood() {
  node_sh 'touch /tmp/stop; pkill xargs; pkill curl; sleep 2; rm /tmp/stop'
  echo "     forged requests got $(node_sh 'sort /tmp/forged | uniq -c' | awk '{printf "%s=%s ", $2, $1}')"
  is "forged requests got 401 or 429 only" "" "$(node_sh 'sort -u /tmp/forged' | grep -vE '^(401|429)$' | tr '\n' ' ' || true)"
}
flood_with 60 yes "Authorization: Bearer $(forged system:serviceaccount:team-x:status-caller)"
under "forged tokens, 60 at a time, another account's name"
stop_flood
flood_with 60 yes "Authorization: Bearer $(forged system:serviceaccount:team-ops:status-caller)"
under "forged tokens, 60 at a time, the same account's name"
stop_flood

# A name of 5.5 KB in each token, and no two alike, which is what fills the
# memory if any part of a stranger's token is kept. One curl holds 60 requests
# open over connections it keeps, because a curl for each is too slow to fill
# anything. Then callers whose token was never seen before, so each of them
# waits with the flood.
mkdir "$work/headers"
# shellcheck disable=SC2016  # JavaScript
node -e 'const { writeFileSync } = require("fs"); const [dir, aud, url] = process.argv.slice(1);
  const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const one = (i) => `next\nsilent\nmax-time = 20\noutput = /dev/null\nwrite-out = "%{http_code}\\n"\nurl = "${url}"\nheader = "Authorization: Bearer ${b({ alg: "RS256" })}.${b({ sub: `${i}-${"x".repeat(5500)}`, aud: [aud], exp: Math.floor(Date.now() / 1000) + 3600 })}.x"\n`;
  for (const f of [0, 1]) writeFileSync(`${dir}/forged-${f}`, Array.from({ length: 2000 }, (_, i) => one(f * 2000 + i)).join("").slice(5))' "$work/headers" "$audience" "$ops_url"
for i in $(seq 20); do echo "Authorization: Bearer $(token team-ops status-caller $audience)" > "$work/headers/new-$i"; done
tar -C "$work" -cf - headers | node_sh 'tar -C /tmp -xf - 2> /dev/null'
node_sh 'rm -f /tmp/forged'
for f in 0 1; do
  docker exec -d "$cluster-control-plane" sh -c "while [ ! -f /tmp/stop ]; do curl --parallel --parallel-immediate --parallel-max 60 -K /tmp/headers/forged-$f >> /tmp/forged; done"
done
sleep 5
under "forged tokens, 120 at a time, another name each time"
is "callers with a token never seen before are answered" "20 200" \
  "$(node_sh "for i in \$(seq 20); do $curl_status -H @/tmp/headers/new-\$i $ops_url; done | sort | uniq -c" | awk '{print $1, $2}')"
is "health during the flood" 200 "$(node_sh "$curl_status $pod")"
stop_flood
is "health after the flood" 200 "$(node_sh "$curl_status $pod")"

echo "--- memory"
kubectl -n status-api get pod -l app.kubernetes.io/name=status-api -o json > "$work/pod"
is "restarts" 0 "$(jq '.items[0].status.containerStatuses[0].restartCount' "$work/pod")"
is "last termination" none "$(jq -r '.items[0].status.containerStatuses[0].lastState.terminated.reason // "none"' "$work/pod")"
read -r limit peak held kills <<< "$(docker exec "$cluster-control-plane" sh -c '
  d=$(cat /tmp/cgroup); echo $(cat $d/memory.max) $(cat $d/memory.peak) $(sort -n /tmp/held | tail -n 1) $(sed -n "s/^oom_kill //p" $d/memory.events)')"
is "the cgroup read is the one with the limit" "$(jq -r '.items[0].spec.containers[0].resources.limits.memory' "$work/pod")" "$((limit / 1048576))Mi"
is "OOM kills" 0 "$kills"
echo "     most held at once during the load: $((held / 1048576)) MiB. Peak with file cache $((peak / 1048576)) MiB, limit $((limit / 1048576)) MiB"
is "at least a quarter of the limit stays free" yes "$([ "$held" -lt $((limit * 3 / 4)) ] && echo yes || echo no)"
is "server errors in the log" 0 "$(kubectl -n status-api logs deployment/status-api | grep -c 'fail:' || true)"

echo "--- remove"
KUBECTL=kubectl scripts/remove.sh > /dev/null
is "nothing of the API is left" "" "$( { kubectl get namespace,clusterrole,clusterrolebinding -o name; kubectl get serviceaccount,role,rolebinding -A -o name; } | grep -E '/status-(api|reader|caller)' || true)"
is "the team namespaces stay" 3 "$(kubectl get namespace -o name | grep -c '/team-')"

[ $status = 0 ] && echo "status API cluster check passed"
exit $status
