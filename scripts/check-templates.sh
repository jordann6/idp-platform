#!/bin/bash
# Offline Backstage template checks (v2 Phase 1). Renders every case in
# tests/templates/cases with tests/templates/render.mjs, then checks the
# output the way a reviewer and the cluster would:
#
#   1. render.mjs itself fails on a form value the field would refuse, an
#      expression that resolves to nothing, or template syntax left behind.
#   2. Each case's claim and catalog entity pass scripts/check-claim-entities.sh
#      on the rendered tree, including the twelve-value comparison for
#      service and deploy entities (ADR-0024, ADR-0029).
#   3. Every rendered claim validates against the XRDs, CEL rules included.
#   4. Every rendered claim passes every admission policy as Argo CD would
#      write it (ADR-0023).
#   5. A deploy case differs from the service case it read only in the image,
#      in both the claim and the entity (ADR-0024).
#   6. Each entity states its size, and a service links a runbook that exists.
#
# Needs crossplane, kyverno, and node with tests/node_modules installed
# (npm ci --prefix tests). No docker: nothing here runs a function.
set -euo pipefail

cd "$(dirname "$0")/.."

crossplane_version=v$(sed -n 's/^CROSSPLANE_VERSION *:= *//p' bootstrap/k3s/Makefile)
cache_dir=${CROSSPLANE_SCHEMA_CACHE:-$HOME/.cache/idp-platform/crossplane-schemas}
if [ -n "${CHECK_OUT:-}" ]; then
  work=$CHECK_OUT
  rm -rf "$work" && mkdir -p "$work"
else
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
fi

status=0
node tests/templates/render.mjs "$work/cases" || status=1

claims=()
cases=0
for dir in "$work"/cases/*/; do
  case_name=$(basename "$dir")
  cases=$((cases + 1))
  if ! sh scripts/check-claim-entities.sh "$dir/out" > "$work/$case_name.pairing" 2>&1; then
    echo "FAIL $case_name: claim and entity pairing"
    sed 's/^/  /' "$work/$case_name.pairing"
    status=1
  fi
  found=0
  for claim in "$dir"/out/claims/*/*.yaml; do
    [ -e "$claim" ] || continue
    claims+=("$claim")
    found=1
  done
  if [ "$found" -eq 0 ]; then
    echo "FAIL $case_name: rendered no claim"
    status=1
  fi
done

mkdir -p "$work/schemas"
cp crossplane/xrds/*.yaml "$work/schemas/"
for claim in "${claims[@]}"; do
  printf -- '---\n' >> "$work/claims.yaml"
  cat "$claim" >> "$work/claims.yaml"
done

if ! crossplane resource validate "$work/schemas" "$work/claims.yaml" \
  --cache-dir="$cache_dir" --error-on-missing-schemas --skip-success-results \
  --crossplane-image="xpkg.crossplane.io/crossplane/crossplane:$crossplane_version" \
  > "$work/validate.txt" 2>&1; then
  echo "FAIL rendered claims: schema validation"
  grep -v '^schemas does not exist' "$work/validate.txt" | sed 's/^/  /'
  status=1
fi

# One claim at a time: the service and deploy cases render the same claim
# name, and kyverno's fake client refuses two objects with one name. Image
# signature policies need the network and run in scripts/check-image-policy.sh.
offline_policies=()
for policy in policies/*.yaml; do
  grep -q '^kind: ImageValidatingPolicy$' "$policy" || offline_policies+=("$policy")
done
for claim in "${claims[@]}"; do
  if ! kyverno apply "${offline_policies[@]}" --resource "$claim" \
    -u policies/tests/require-review-source/argocd/userinfo.yaml -t > "$work/kyverno.txt" 2>&1; then
    echo "FAIL ${claim#"$work"/cases/}: admission policies"
    grep -E 'Fail|Error' "$work/kyverno.txt" | sed 's/^/  /'
    status=1
  fi
done

for dir in "$work"/cases/deploy-*/; do
  [ -d "$dir" ] || continue
  deploy=$(basename "$dir")
  source=$(sed -n 's/^catalogFrom: *//p' "tests/templates/cases/$deploy.yaml")
  changed=$(diff -r "$work/cases/$source/out" "$dir/out" | grep '^[<>]' || true)
  if [ -z "$changed" ]; then
    echo "FAIL $deploy: nothing changed from $source"
    status=1
  elif printf '%s\n' "$changed" | grep -vqE '^[<>] +(image|platform\.jordandesigns\.io/image): '; then
    echo "FAIL $deploy: changed more than the image from $source"
    printf '%s\n' "$changed" | sed 's/^/  /'
    status=1
  fi
done

# A service case's first claim runs the platform's reference app v1 by
# digest, on its readiness path, bound to a database (ADR-0029). The all-zero
# placeholder used before that repository's first publish fails here.
reference_image='public.ecr.aws/l1l7k5g9/idp-platform-apps/platform.reference-app@sha256:'
placeholder=0000000000000000000000000000000000000000000000000000000000000000
for dir in "$work"/cases/service-*/; do
  [ -d "$dir" ] || continue
  service=$(basename "$dir")
  for claim in "$dir"/out/claims/*/*.yaml; do
    image=$(sed -n 's/^  image: *//p' "$claim")
    case "$image" in
      "$reference_image"*) ;;
      *) echo "FAIL $service: first image is '$image', not the reference app"; status=1 ;;
    esac
    if [ "${image#"$reference_image"}" = "$placeholder" ]; then
      echo "FAIL $service: reference app digest is the placeholder"
      status=1
    fi
    grep -qx '  healthPath: /healthz/ready' "$claim" \
      || { echo "FAIL $service: healthPath is not /healthz/ready"; status=1; }
    grep -q '^  databaseRef:$' "$claim" \
      || { echo "FAIL $service: no databaseRef"; status=1; }
  done
done

# What the Status tab reads from an entity (ADR-0031). A size, and for a
# service a link titled Runbook to a file that this commit has.
main=https://github.com/jordann6/idp-platform/blob/main/
for entity in "$work"/cases/*/out/backstage/catalog/resources/*/*.yaml; do
  grep -qE '^    platform\.jordandesigns\.io/size: (small|medium|large)$' "$entity" \
    || { echo "FAIL ${entity#"$work"/cases/}: no size"; status=1; }
  case "$entity" in *.webservice.yaml) ;; *) continue ;; esac
  runbook=$(grep -B1 '^      title: Runbook$' "$entity" | sed -n 's/^    - url: *//p')
  case "$runbook" in
    "$main"?*) [ -f "${runbook#"$main"}" ] || { echo "FAIL ${entity#"$work"/cases/}: no file for $runbook"; status=1; } ;;
    *) echo "FAIL ${entity#"$work"/cases/}: no Runbook link"; status=1 ;;
  esac
done

echo "${#claims[@]} claims from $cases cases"
if [ "$status" -eq 0 ]; then
  echo "ok   templates"
fi
exit $status
