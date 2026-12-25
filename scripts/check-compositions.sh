#!/bin/bash
# Offline Composition checks (v2 Phase 1). For every case under
# tests/render/cases/<case>/:
#
#   1. crossplane render runs the case's XR (xr.yaml, plus observed.yaml when
#      the case needs provider state and required.yaml when its pipeline asks
#      for a resource by name, such as a bound Database) through the
#      Composition its kind and
#      cloud label select, with the real functions and EnvironmentConfigs.
#      A platform-*.yaml in the case replaces that fixture of
#      tests/render/environment, for example to enable the internal ALB.
#   2. crossplane resource validate checks the XR and every composed resource
#      against the XRDs and the CRDs of the providers make installs
#      (crossplane/providers/*/providers.yaml, database.yaml, and binding.yaml), including
#      unknown fields; a kind with no schema fails the check. This is the gap
#      that let the Cloud Run ports bug through (ADR-0022).
#   3. tests/render/activation.mjs checks that every composed type is
#      activated by a ManagedResourceActivationPolicy in crossplane/providers.
#   4. kyverno apply runs every admission policy over the XR and the composed
#      resources, as Argo CD would write them, so a Composition cannot compose
#      a non-compliant resource without failing here (ADR-0023).
#   5. tests/render/assert.mjs checks the case's expect file.
#
# A case whose expect file says "render fail <text>" must fail to render with
# that text in the error instead; the admission policies then run on its XR,
# and its policy lines say which policy refuses it before the Composition can.
#
# SHARD=<i>/<n> runs every n-th case starting at the i-th, so CI can split the
# cases across n jobs. Unset runs every case. The shards of one n cover every
# case exactly once.
#
# Needs docker (functions run as containers), crossplane, kyverno, and node
# with tests/node_modules installed (npm ci --prefix tests). Network is needed
# only on the first run, to pull function images and provider schemas.
set -euo pipefail

cd "$(dirname "$0")/.."

shard=${SHARD:-1/1}
if ! [[ $shard =~ ^([1-9][0-9]?)/([1-9][0-9]?)$ ]] || [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
  echo "SHARD must be <i>/<n> with 1 <= i <= n, got: $shard"
  exit 1
fi
shard_index=${BASH_REMATCH[1]}
shard_total=${BASH_REMATCH[2]}

crossplane_version=v$(sed -n 's/^CROSSPLANE_VERSION *:= *//p' bootstrap/k3s/Makefile)
cache_dir=${CROSSPLANE_SCHEMA_CACHE:-$HOME/.cache/idp-platform/crossplane-schemas}
# CHECK_OUT=<dir> keeps every rendered output, validation result, and policy
# report there for reading; otherwise they go to a temporary directory.
if [ -n "${CHECK_OUT:-}" ]; then
  work=$CHECK_OUT
  rm -rf "$work" && mkdir -p "$work"
else
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
fi

# crossplane render accepts only Function objects; functions.yaml also holds
# the DeploymentRuntimeConfig they share.
awk 'BEGIN { RS = "\n---\n" } /\nkind: Function\n/ { printf "---\n%s\n", $0 }' \
  crossplane/functions/functions.yaml > "$work/functions.yaml"

# crossplane render pulls a missing image inside the first case's own time
# limit, so a slow registry reads as a failed case. Pull them first, with
# retries, and name the image when it cannot be had. Images already present
# are not pulled again.
pull() {
  local image=$1 attempt
  docker image inspect "$image" > /dev/null 2>&1 && return
  for attempt in 1 2 3; do
    docker pull --quiet "$image" > /dev/null && return
    echo "pull $attempt of 3 failed: $image"
    [ "$attempt" -eq 3 ] || sleep "${RETRY_SECONDS:-10}"
  done
  return 1
}
images=$(sed -n 's/^  package: *//p' "$work/functions.yaml")
[ -n "$images" ] || { echo "no function images in crossplane/functions/functions.yaml"; exit 1; }
for image in $images "xpkg.crossplane.io/crossplane/crossplane:$crossplane_version"; do
  pull "$image" || { echo "FAIL could not pull $image, no case was run"; exit 1; }
done

# Schemas come from the Provider objects make installs, so validation sees
# exactly the provider versions a session would run, and a composed kind whose
# provider is in no manifest fails as a missing schema.
mkdir -p "$work/schemas"
cp crossplane/xrds/*.yaml "$work/schemas/"
for manifest in crossplane/providers/*/providers.yaml crossplane/providers/*/database.yaml crossplane/providers/*/binding.yaml; do
  awk 'BEGIN { RS = "\n---\n" } /\nkind: Provider\n/ { printf "---\n%s\n", $0 }' "$manifest"
done > "$work/schemas/providers.yaml"

# The synced region map is used as committed. The bootstrap-only
# EnvironmentConfigs in crossplane/providers are templates that make fills
# from Terraform outputs, so the cases use fixtures in tests/render/environment
# shaped like what make writes. Each fixture must carry exactly its template's
# keys, so a new key in a template cannot be missed here.
status=0
required=(-e crossplane/environment/platform-regions.yaml)
for template in crossplane/providers/*/platform-*.yaml; do
  fixture="tests/render/environment/$(basename "$template")"
  keys() { sed -n 's/^    \([A-Za-z]*\):.*/\1/p' "$1" | sort; }
  if [ ! -f "$fixture" ]; then
    echo "FAIL missing fixture $fixture for $template"
    status=1
  elif [ "$(keys "$template")" != "$(keys "$fixture")" ]; then
    echo "FAIL $fixture keys differ from $template"
    status=1
  fi
  required+=(-e "$fixture")
done

userinfo=policies/tests/require-review-source/argocd/userinfo.yaml
# Image signature policies verify against registries and Rekor, so they are
# left to scripts/check-image-policy.sh; everything else here is offline.
policies=()
for policy in policies/*.yaml; do
  grep -q '^kind: ImageValidatingPolicy$' "$policy" || policies+=("$policy")
done

total=0
count=0
for dir in tests/render/cases/*/; do
  total=$((total + 1))
  [ $(((total - 1) % shard_total + 1)) -eq "$shard_index" ] || continue
  case_name=$(basename "$dir")
  count=$((count + 1))
  xr="$dir/xr.yaml"
  kind=$(sed -n 's/^kind: *//p' "$xr" | head -n 1)
  cloud=$(sed -n 's/^ *platform\.jordandesigns\.io\/cloud: *//p' "$xr" | head -n 1)
  lower=$(printf '%s' "$kind" | tr '[:upper:]' '[:lower:]')
  composition="crossplane/compositions/x$lower-$cloud.yaml"
  xrd="crossplane/xrds/x$lower.yaml"
  out="$work/$case_name"
  mkdir -p "$out"

  environment=("${required[@]}")
  for own in "$dir"platform-*.yaml; do
    [ -e "$own" ] || continue
    fixture="tests/render/environment/$(basename "$own")"
    replaced=0
    for i in "${!environment[@]}"; do
      [ "${environment[$i]}" = "$fixture" ] && environment[i]=$own && replaced=1
    done
    if [ "$replaced" -eq 0 ] || [ "$(keys "$own")" != "$(keys "$fixture")" ]; then
      echo "FAIL $case_name: $(basename "$own") does not replace a fixture with the same keys"
      status=1
      continue 2
    fi
  done

  observed=()
  [ -f "$dir/observed.yaml" ] && observed=(-o "$dir/observed.yaml")
  # ADR-0029: resources the pipeline asks for by name, such as the Database a
  # WebService binds to, mocked per case.
  # __IN_4_MINUTES__ and __IN_1_HOUR__ there are times relative to this run.
  if [ -f "$dir/required.yaml" ]; then
    in_minutes() { node -e 'console.log(new Date(Date.now() + process.argv[1] * 6e4).toISOString().slice(0, 19) + "Z")' "$1"; }
    sed -e "s/__IN_4_MINUTES__/$(in_minutes 4)/" -e "s/__IN_1_HOUR__/$(in_minutes 60)/" \
      "$dir/required.yaml" > "$out/required.yaml"
    observed+=(-e "$out/required.yaml")
  fi

  render() {
    crossplane render "$xr" "$composition" "$work/functions.yaml" \
      --crossplane-version="$crossplane_version" --xrd "$xrd" -x \
      "${environment[@]}" ${observed[@]+"${observed[@]}"} 2> "$out/render.err"
  }

  expected_error=$(sed -n 's/^render fail *//p' "$dir/expect")
  if [ -n "$expected_error" ]; then
    if render > "$out/rendered.yaml"; then
      echo "FAIL $case_name: render succeeded, expected an error containing: $expected_error"
      status=1
    elif ! grep -qF "$expected_error" "$out/render.err"; then
      echo "FAIL $case_name: render failed without the expected text: $expected_error"
      sed 's/^/  /' "$out/render.err"
      status=1
    else
      kyverno apply "${policies[@]}" --resource "$dir/xr.yaml" -u "$userinfo" \
        --policy-report --output-format json > "$out/report.json" 2> "$out/kyverno.err" || true
      if node tests/render/assert.mjs "$dir/xr.yaml" "$dir/expect" "$out/report.json"; then
        echo "ok   $case_name (refused: $expected_error)"
      else
        echo "FAIL $case_name (details above)"
        status=1
      fi
    fi
    continue
  fi

  if ! render > "$out/rendered.yaml"; then
    echo "FAIL $case_name: render failed"
    sed 's/^/  /' "$out/render.err"
    status=1
    continue
  fi

  # Every stage runs even when an earlier one fails, so one regression shows
  # all of its symptoms rather than only the first.
  case_ok=1
  if ! crossplane resource validate "$work/schemas" "$out/rendered.yaml" \
    --cache-dir="$cache_dir" --error-on-missing-schemas --skip-success-results \
    --crossplane-image="xpkg.crossplane.io/crossplane/crossplane:$crossplane_version" \
    > "$out/validate.txt" 2>&1; then
    echo "  FAIL schema validation"
    grep -v '^schemas does not exist' "$out/validate.txt" | sed 's/^/    /'
    case_ok=0
  fi

  if ! node tests/render/activation.mjs "$out/rendered.yaml" crossplane/providers/*/mrap*.yaml; then
    case_ok=0
  fi

  # Exit status is ignored here: a case may expect a policy to fail, and
  # assert.mjs decides from the report.
  node tests/render/as-applied.mjs "$xr" "$out/rendered.yaml" > "$out/applied.yaml" || case_ok=0
  kyverno apply "${policies[@]}" --resource "$out/applied.yaml" -u "$userinfo" \
    --policy-report --output-format json > "$out/report.json" 2> "$out/kyverno.err" || true

  node tests/render/assert.mjs "$out/rendered.yaml" "$dir/expect" "$out/report.json" || case_ok=0

  if [ "$case_ok" -eq 1 ]; then
    echo "ok   $case_name"
  else
    echo "FAIL $case_name (details above)"
    status=1
  fi
done

if [ "$count" -eq 0 ]; then
  echo "no cases under tests/render/cases for shard $shard"
  exit 1
fi
echo "$count of $total cases (shard $shard)"
exit $status
