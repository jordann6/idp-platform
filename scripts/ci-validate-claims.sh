#!/bin/bash
# Judges the claims a pull request touches, for the required templates job
# (ADR-0030). PR_BASE is the pull request's base commit.
#
#   1. claims/ holds only claim files, and every pair agrees, judged by the
#      base commit's script as well as this one's.
#   2. Every claim the pull request adds or changes, or whose catalog entity
#      it changes, is judged in full by this commit's validator and again by
#      the base commit's, with the base's policies and XRDs. Both must pass,
#      so a pull request cannot loosen a rule and use it at once. A rule
#      change that a claim needs is merged first, on its own.
#   3. When the validator, a policy, an XRD or the team list changes, every
#      claim in the repository is judged by this commit's validator.
#
# The base validator runs with the base's own locked npm packages. What this
# cannot stop is a pull request that edits this file or the workflow, which
# needs a reviewer (contracts/README.md).
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -z "${PR_BASE:-}" ]; then
  echo "not a pull request, no changed claims to judge"
  exit 0
fi

work=$(mktemp -d)
base=$work/base
trap 'git worktree remove --force "$base" 2> /dev/null || true; rm -rf "$work"' EXIT
git cat-file -e "$PR_BASE^{commit}" 2> /dev/null || git fetch --quiet --depth=1 origin "$PR_BASE"
git worktree add --quiet --detach "$base" "$PR_BASE"

status=0
echo "== layout and pairing, this commit's rules"
scripts/check-claim-entities.sh || status=1
echo "== layout and pairing, the base commit's rules"
"$base/scripts/check-claim-entities.sh" "$PWD" || status=1

# Read from files, so that a git failure stops the script instead of reading
# as no changes.
git diff -z --name-only --no-renames --diff-filter=d "$PR_BASE" HEAD -- claims > "$work/claims"
git diff -z --name-only --no-renames --diff-filter=d "$PR_BASE" HEAD -- backstage/catalog/resources > "$work/entities"
git diff -z --name-only --no-renames "$PR_BASE" HEAD -- policies crossplane/xrds scripts/validate-claim \
  scripts/ci-validate-claims.sh scripts/check-claim-entities.sh scripts/check-team-clouds.sh tests/validate-claim \
  tests/package.json tests/package-lock.json backstage/catalog bootstrap/k3s/Makefile \
  ':!backstage/catalog/resources' > "$work/rules"
git ls-files -z -- claims > "$work/all"

changed=()
while IFS= read -r -d '' file; do
  [ "${file##*/}" = .gitkeep ] || changed+=("$file")
done < "$work/claims"
while IFS= read -r -d '' file; do
  claim=claims/${file#backstage/catalog/resources/}
  [ ! -e "$claim" ] || changed+=("$claim")
done < "$work/entities"
all=()
while IFS= read -r -d '' file; do
  [ "${file##*/}" = .gitkeep ] || all+=("$file")
done < "$work/all"

judge() {
  local validator=$1
  shift
  "$validator" -- "$@" || status=1
}

if [ "${#changed[@]}" -eq 0 ]; then
  echo "== no claim added or changed"
elif [ -x "$base/scripts/validate-claim" ]; then
  echo "== changed claims, the base commit's validator, policies and XRDs"
  if cmp -s tests/package-lock.json "$base/tests/package-lock.json" && cmp -s tests/package.json "$base/tests/package.json" && [ -d tests/node_modules ]; then
    cp -R tests/node_modules "$base/tests/"
  else
    npm ci --prefix "$base/tests" --ignore-scripts --no-audit --no-fund --silent
  fi
  judge "$base/scripts/validate-claim" "${changed[@]}"
else
  echo "== the base commit has no validator, so only this commit's judges the changed claims"
fi

if [ -s "$work/rules" ] && [ "${#all[@]}" -gt 0 ]; then
  echo "== a rule changed, so every claim is judged by this commit's validator"
  judge scripts/validate-claim "${all[@]}"
elif [ "${#changed[@]}" -gt 0 ]; then
  echo "== changed claims, this commit's validator"
  judge scripts/validate-claim "${changed[@]}"
fi
exit "$status"
