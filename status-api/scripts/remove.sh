#!/bin/bash
# Removes everything scripts/install.sh added. Uses the same KUBECTL.
set -euo pipefail
cd "$(dirname "$0")/.."
read -ra kube <<< "${KUBECTL:?}"
"${kube[@]}" delete -f manifests/teams -f manifests/backstage-caller.yaml -f manifests/status-api.yaml --ignore-not-found --wait --timeout=120s
