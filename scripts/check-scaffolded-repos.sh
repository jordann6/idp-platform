#!/bin/sh
# Lists every scaffolded service that exists in only some of its three
# halves (ADR-0024): a repository in the idp-platform-apps organization, an
# ECR Public repository under idp-platform-apps/, and a Component entity in
# this repository carrying the platform.jordandesigns.io/repository
# annotation. The scaffolder run is not a transaction and teardown is three
# separate steps, so an abandoned half is found here rather than forgotten.
# Needs gh (read access to the organization) and AWS credentials that can
# describe ECR Public repositories. Exits 1 when anything is unmatched.
#
# platform.* names are the platform's own repositories, not scaffolded
# services, and are skipped. platform.reference-app has a GitHub repository
# and an ECR Public repository but on purpose no catalog entity: an entity
# with the repository annotation would offer it in the deploy template's
# picker (ADR-0029).
set -eu

org=idp-platform-apps
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Each listing goes to a file before it is filtered. In a pipeline a failed
# gh or aws call (an expired SSO session, say) would leave an empty list and
# report every service as missing that half, instead of stopping here.
gh repo list "$org" --limit 1000 --json name --jq '.[].name' > "$tmp/github.raw"
sort -u "$tmp/github.raw" > "$tmp/github"

aws ecr-public describe-repositories --region us-east-1 --query 'repositories[].repositoryName' --output text > "$tmp/ecr.raw"
tr '\t' '\n' < "$tmp/ecr.raw" | sed -n "s|^$org/||p" | sort -u > "$tmp/ecr"

for entity in backstage/catalog/resources/*/*.webservice.yaml; do
  [ -e "$entity" ] || continue
  sed -n "s|^    platform\.jordandesigns\.io/repository: *$org/||p" "$entity"
done | sort -u > "$tmp/catalog"

sort -u "$tmp/github" "$tmp/ecr" "$tmp/catalog" > "$tmp/all"
platform=$(grep -c '^platform\.' "$tmp/all" || true)
for half in github ecr catalog; do
  grep -v '^platform\.' "$tmp/$half" > "$tmp/$half.svc" || true
done

status=0
while read -r name; do
  [ -n "$name" ] || continue
  case "$name" in platform.*) continue ;; esac
  missing=
  grep -qx "$name" "$tmp/github" || missing="$missing github"
  grep -qx "$name" "$tmp/ecr" || missing="$missing ecr-public"
  grep -qx "$name" "$tmp/catalog" || missing="$missing catalog"
  if [ -n "$missing" ]; then
    echo "$name: missing$missing"
    status=1
  fi
done < "$tmp/all"

if [ "$status" -eq 0 ]; then
  echo "github $(wc -l < "$tmp/github.svc" | tr -d ' '), ecr-public $(wc -l < "$tmp/ecr.svc" | tr -d ' '), catalog $(wc -l < "$tmp/catalog.svc" | tr -d ' '): every service has all three halves (platform.* skipped, $platform found)"
fi
exit "$status"
