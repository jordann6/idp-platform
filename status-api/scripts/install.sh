#!/bin/bash
# Installs the status API on the cluster KUBECTL points at, then asks it real
# questions. make status-api-install and scripts/check-cluster.sh both run this,
# so the tested path is the used one (ADR-0031).
#
#   KUBECTL        the kubectl command, with its kubeconfig and context
#   IMAGE          the image, already in the node's containerd
#   MASK_LITERALS  names to mask in answers, comma separated, may be empty
#   SERVICE_CIDR, NODE_CIDR  only for a cluster with other addresses than ours
#
# Safe to run again. It restarts the pod every time, because the pod reads the
# mask list only at start.
set -euo pipefail
cd "$(dirname "$0")/.."

read -ra kube <<< "${KUBECTL:?}"
k() { "${kube[@]}" "$@"; }
teams="team-demo team-data team-ops"
audience=status.platform.jordandesigns.io
# Written out, so an address change in the manifest cannot make sed a no-op.
service_cidr=10.43.0.1/32 node_cidr=10.60.32.0/20

[[ "${IMAGE:?}" =~ ^[a-z0-9./-]+:[A-Za-z0-9._-]+$ ]] || { echo "IMAGE is not name:tag" >&2; exit 1; }
for want in "image: idp-status-api:__STATUS_API_IMAGE_TAG__" "cidr: $service_cidr" "cidr: $node_cidr"; do
  grep -qF "$want" manifests/status-api.yaml || { echo "manifests/status-api.yaml no longer has '$want'" >&2; exit 1; }
done
for ns in $teams argocd crossplane-system backstage; do
  k get namespace "$ns" > /dev/null || { echo "namespace $ns is missing. Install Argo CD, the team apps and Backstage first" >&2; exit 1; }
done
service_ip=$(k -n default get service kubernetes -o 'jsonpath={.spec.clusterIP}')
[ "$service_ip/32" = "${SERVICE_CIDR:-$service_cidr}" ] || { echo "the Kubernetes API is at another service address than the NetworkPolicy allows" >&2; exit 1; }

k create namespace status-api --dry-run=client -o yaml | k apply -f - > /dev/null
k -n status-api create configmap status-api-mask --from-literal=literals="${MASK_LITERALS:-}" --dry-run=client -o yaml | k apply -f - > /dev/null
k apply -f manifests/teams -f manifests/backstage-caller.yaml
sed -e "s#idp-status-api:__STATUS_API_IMAGE_TAG__#$IMAGE#" -e "s#$service_cidr#${SERVICE_CIDR:-$service_cidr}#" -e "s#$node_cidr#${NODE_CIDR:-$node_cidr}#" \
  manifests/status-api.yaml | k apply -f -
k -n status-api rollout restart deployment/status-api > /dev/null
k -n status-api rollout status deployment/status-api --timeout=180s \
  || { k -n status-api describe pod | tail -n 20; k -n status-api logs deployment/status-api --tail=20; exit 1; }

# Tokens stay in memory and go to curl on standard input, never in its arguments.
log=$(mktemp)
k -n status-api port-forward deployment/status-api :8080 > "$log" 2>&1 &
forward=$!
trap 'kill "$forward" 2> /dev/null || true; wait "$forward" 2> /dev/null || true; rm -f "$log"' EXIT
for _ in $(seq 50); do grep -q 'Forwarding from 127' "$log" && break; sleep 0.2; done
port=$(sed -n 's/.*127.0.0.1:\([0-9]*\).*/\1/p' "$log" | head -n 1)
[ -n "$port" ] || { echo "the port-forward did not start" >&2; exit 1; }
status=0
asks() { # text expected team [token]
  local got
  got=$({ [ -z "${4:-}" ] || printf 'header = "Authorization: Bearer %s"\n' "$4"; } |
    curl -s -m 20 -o /dev/null -w '%{http_code}' -K - "http://127.0.0.1:$port/v1/teams/$3/services") || true
  if [ "$got" = "$2" ]; then echo "ok   $1 ($2)"; else echo "FAIL $1: wanted $2, got $got"; status=1; fi
}
asks "no token is refused" 401 team-demo
for team in $teams; do
  token=$(k -n "$team" create token status-caller --audience "$audience" --duration=10m)
  for other in $teams; do
    if [ "$other" = "$team" ]; then asks "$team reads its own services" 200 "$team" "$token"
    else asks "$team is refused the services of $other" 403 "$other" "$token"; fi
  done
done
exit "$status"
