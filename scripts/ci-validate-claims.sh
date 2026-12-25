#!/bin/bash
# Judges the claims a pull request touches, for the required templates job
# (ADR-0030). PR_BASE is the pull request's base commit.
#
#   1. The base commit's scripts judge first, before any other code from the
#      pull request has run on this machine. claims/ holds only claim files
#      and every pair agrees, and every claim the pull request adds or
#      changes, or whose catalog entity it changes, passes in full with the
#      base's policies and XRDs. A refusal ends the run here, because code
#      that runs later could undo it.
#   2. This commit's scripts then judge the same. Both must pass, so a pull
#      request cannot loosen a rule and use it at once. A rule change that a
#      claim needs is merged first, on its own.
#   3. When the validator, a policy, an XRD or the team list changes, every
#      claim in the repository is judged by this commit's validator.
#
# Only a pull request into main can pass. A result belongs to a commit, not to
# a pull request, so one earned against another branch would still be there
# after the target was switched to main. The job is required, so this covers
# every other check too. A switch starts no run by itself, closing and opening
# the pull request again does.
#
# The base validator always gets the base's own locked npm packages, never
# the ones in this checkout, which a pull request can commit. The workflow
# runs this straight after the checkout for the same reason.
#
# This file and the workflow themselves come from the pull request, so
# nothing here stops one that edits them. A pull request that edits any
# script this job runs needs a reviewer (contracts/README.md).
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "${GITHUB_EVENT_NAME:-}" = pull_request ] && [ "${GITHUB_BASE_REF:-}" != main ]; then
  echo "this pull request targets '${GITHUB_BASE_REF:-}', and only one into main can pass. After switching the target, close and open it again to run the checks" >&2
  exit 1
fi
# A manual run on another branch would leave a pass on its commit as well.
if [ -n "${GITHUB_EVENT_NAME:-}" ] && [ "$GITHUB_EVENT_NAME" != pull_request ] && [ "${GITHUB_REF:-}" != refs/heads/main ]; then
  echo "a $GITHUB_EVENT_NAME run on '${GITHUB_REF:-}' judges no claim, and only main can pass that way" >&2
  exit 1
fi

if [ -z "${PR_BASE:-}" ]; then
  if [ "${GITHUB_EVENT_NAME:-}" = pull_request ]; then
    echo "PR_BASE is empty on a pull request, so nothing could be judged" >&2
    exit 2
  fi
  echo "not a pull request, no changed claims to judge"
  exit 0
fi

work=$(mktemp -d)
base=$work/base
trap 'git worktree remove --force "$base" 2> /dev/null || true; rm -rf "$work"' EXIT
git cat-file -e "$PR_BASE^{commit}" 2> /dev/null || git fetch --quiet --depth=1 origin "$PR_BASE"
git worktree add --quiet --detach "$base" "$PR_BASE"

# Read from files, so that a git failure stops the script instead of reading
# as no changes.
git diff -z --name-only --no-renames --diff-filter=d "$PR_BASE" HEAD -- claims > "$work/claims"
git diff -z --name-only --no-renames --diff-filter=d "$PR_BASE" HEAD -- backstage/catalog/resources > "$work/entities"
git diff -z --name-only --no-renames "$PR_BASE" HEAD -- policies crossplane/xrds scripts/validate-claim \
  scripts/ci-validate-claims.sh scripts/check-claim-entities.sh scripts/check-team-clouds.sh tests/validate-claim \
  tests/package.json tests/package-lock.json backstage/catalog bootstrap/k3s/Makefile \
  ':(glob)**/.gitattributes' \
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

# Only exit 0 is a pass. --offline is never given here, so 3 (valid-offline)
# would mean a validator that skipped the signature unasked, and fails too.
status=0
judge() {
  local validator=$1
  shift
  "$validator" -- "$@" || status=1
}
install() {
  (cd "$1" && npm ci --ignore-scripts --prefer-offline --no-audit --no-fund --silent)
}

echo "== layout and pairing, the base commit's rules"
"$base/scripts/check-claim-entities.sh" "$PWD" || status=1
if [ "${#changed[@]}" -eq 0 ]; then
  echo "== no claim added or changed"
elif [ -x "$base/scripts/validate-claim" ]; then
  echo "== changed claims, the base commit's validator, policies and XRDs"
  install "$base/tests"
  judge "$base/scripts/validate-claim" "${changed[@]}"
else
  echo "== the base commit has no validator, so the changed claims cannot be judged" >&2
  exit 2
fi
if [ "$status" -ne 0 ]; then
  echo "== refused by the base commit's rules, so nothing from this commit was run"
  exit 1
fi

# From here on code from the pull request runs.
echo "== layout and pairing, this commit's rules"
scripts/check-claim-entities.sh || status=1
if [ "${#changed[@]}" -gt 0 ] || [ -s "$work/rules" ]; then
  [ -d tests/node_modules ] || install tests
fi
if [ -s "$work/rules" ] && [ "${#all[@]}" -gt 0 ]; then
  echo "== a rule changed, so every claim is judged by this commit's validator"
  judge scripts/validate-claim "${all[@]}"
elif [ "${#changed[@]}" -gt 0 ]; then
  echo "== changed claims, this commit's validator"
  judge scripts/validate-claim "${changed[@]}"
fi
exit "$status"
