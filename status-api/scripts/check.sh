#!/bin/bash
# Offline check of the status API (ADR-0031). Checks that the AWS readings the
# tests use are what the real checker writes today, runs the unit tests, then
# validates every 200 answer they produced against the contract's own schema
# with the contract's own validator (Ajv, tests/package.json), then proves the
# team RBAC passes the least-privilege-connsecret admission policy.
#
# Needs dotnet, node with tests/ installed (npm ci --prefix tests), kyverno and
# python3.
set -euo pipefail
cd "$(dirname "$0")/../.."

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

python3 -B status-api/tests/make-aws-readings.py | diff - status-api/tests/StatusApi.Tests/Readings/aws.json > "$work/readings" \
  || { head -n 40 "$work/readings"; echo "FAIL the AWS checker writes something else than the recorded readings (tests/make-aws-readings.py)"; exit 1; }
(cd status-api && STATUS_RESPONSES=$work dotnet test --project tests/StatusApi.Tests -c Release > "$work/log" 2>&1) \
  || { grep -v ' info: ' "$work/log" | tail -n 60; echo "FAIL unit tests"; exit 1; }
grep -E '^ +(total|failed|succeeded):' "$work/log"
node status-api/scripts/validate-responses.mjs "$work"

resources=()
for f in status-api/manifests/teams/*.yaml status-api/manifests/backstage-caller.yaml; do resources+=(--resource "$f"); done
kyverno apply policies/least-privilege-connsecret.yaml "${resources[@]}" > "$work/kyverno" 2>&1 \
  || { cat "$work/kyverno"; echo "FAIL admission policy"; exit 1; }
tail -n 1 "$work/kyverno"
echo "status API check passed"
