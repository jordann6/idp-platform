#!/bin/sh
# Every claim under claims/<team>/ must have a catalog entity under
# backstage/catalog/resources/<team>/ with the same file name, and the
# reverse. Each template writes both in one pull request; this check stops a
# teardown that removes only one of them. Files are <name>.yaml for a Database
# and <name>.webservice.yaml for a WebService; XR names cannot contain dots,
# so the two never collide. Directories starting with an underscore hold
# platform entities and are skipped.
#
# An entity written by the service or deploy template (it carries the
# platform.jordandesigns.io/repository annotation) also mirrors every claim
# value as an annotation, because the deploy template re-renders the claim
# from them (ADR-0024). For those, each value must match the claim, so a
# claim edited by hand cannot drift from what the next deploy would render.
# Both files are template output with one key per line, so plain text
# extraction is enough; a value that cannot be read counts as a mismatch.
#
# Argo CD loads more from a team's folder than claim files. It reads .yml,
# .json and .jsonnet, switches tool on a kustomization.yaml, merges
# .argocd-source.yaml into the Application, and follows links. So anything
# under claims/ that is not a regular file named claims/<team>/<name>.yaml or
# .gitkeep is refused here, before anything else looks at it.
#
# An optional argument names another root to check, laid out like this
# repository; scripts/check-templates.sh uses it on rendered template output.
set -eu

if [ $# -gt 0 ]; then
  cd "$1"
fi

status=0
LC_ALL=C
export LC_ALL

# refuse_paths <why> <paths>: one line per path that broke a layout rule.
refuse_paths() {
  [ -n "$2" ] || return 0
  printf '%s\n' "$2" | sed "s|^|$1: |"
  status=1
}

if [ -e claims ] || [ -L claims ]; then
  found=$(find claims ! -type d ! -name .DS_Store)
  dirs=$(find claims -type d)
  links=$(find claims -type l)
  refuse_paths "not a claim file (claims/<team>/<name>.yaml or .gitkeep)" \
    "$(printf '%s\n' "$found" | grep -vE '^(claims/[a-z0-9][a-z0-9-]*/([a-z0-9]([a-z0-9-]*[a-z0-9])?(\.webservice)?\.yaml|\.gitkeep))?$' || true)"
  refuse_paths "Argo CD would read this as Kustomize" \
    "$(printf '%s\n' "$found" | grep -E '/kustomization\.yaml$' || true)"
  refuse_paths "not a team folder (claims/<team>)" \
    "$(printf '%s\n' "$dirs" | grep -vE '^claims(/[a-z0-9][a-z0-9-]*)?$' || true)"
  refuse_paths "a symbolic link, not a regular file" "$links"
  # What git will check out elsewhere, which a checkout without link support
  # hides.
  if [ -e .git ]; then
    modes=$(git ls-files -s -- claims)
    refuse_paths "not a regular file in git" "$(printf '%s\n' "$modes" | grep -vE '^(100(644|755) .*)?$' || true)"
  fi
fi

# claim_value <file> <key>: value of a two-space-indented spec key.
claim_value() {
  sed -n "s/^  $2: *//p" "$1" | head -n 1
}

# claim_size <file>: the size without quotes or a comment, small when unset as
# in the XRD.
claim_size() {
  size=$(claim_value "$1" size | sed "s/ *#.*//; s/[\"']//g")
  echo "${size:-small}"
}

# entity_databases <file>: resources under dependsOn, one per line.
entity_databases() {
  sed -n 's/^    - resource:default\///p' "$1"
}

# claim_database <file>: name under spec.databaseRef (ADR-0029).
claim_database() {
  sed -n '/^  databaseRef:$/{n;s/^    name: *//p;}' "$1" | head -n 1
}

# claim_label <file>: the cloud label under compositionSelector.
claim_label() {
  sed -n 's/^ *platform\.jordandesigns\.io\/cloud: *//p' "$1" | head -n 1
}

# annotation <file> <key>: value of platform.jordandesigns.io/<key>, quotes removed.
annotation() {
  sed -n "s/^    platform\.jordandesigns\.io\/$2: *//p" "$1" | head -n 1 | sed 's/^"\(.*\)"$/\1/'
}

compare() {
  if [ -z "$3" ] || [ "$3" != "$4" ]; then
    echo "$1: $2 is '$4' in the claim but '$3' on the entity"
    status=1
  fi
}

check_values() {
  claim=$1
  entity=$2
  # The cost estimate reads the size and the database from the entity, so an
  # entity that states a size must match its claim in both. One without a size
  # gets no total, and is refused only when the deploy template would render
  # the claim from it.
  grep -qE '^    platform\.jordandesigns\.io/(size|repository):' "$entity" || return 0
  compare "$entity" size "$(annotation "$entity" size)" "$(claim_size "$claim")"
  case "$claim" in *.webservice.yaml)
    database=$(claim_database "$claim")
    wanted=${database:+"$(claim_value "$claim" namespace)-$database"}
    named=$(entity_databases "$entity")
    if [ "$named" != "$wanted" ]; then
      echo "$entity: dependsOn names '$named' but the claim's database is '$wanted'"
      status=1
    fi ;;
  esac
  grep -q '^    platform\.jordandesigns\.io/repository:' "$entity" || return 0
  compare "$entity" image "$(annotation "$entity" image)" "$(claim_value "$claim" image)"
  compare "$entity" port "$(annotation "$entity" port)" "$(claim_value "$claim" port)"
  compare "$entity" healthPath "$(annotation "$entity" health-path)" "$(claim_value "$claim" healthPath)"
  compare "$entity" visibility "$(annotation "$entity" visibility)" "$(claim_value "$claim" visibility)"
  compare "$entity" maxInstances "$(annotation "$entity" max-instances)" "$(claim_value "$claim" maxInstances)"
  compare "$entity" environment "$(annotation "$entity" environment)" "$(claim_value "$claim" environment)"
  compare "$entity" costCenter "$(annotation "$entity" cost-center)" "$(claim_value "$claim" costCenter)"
  compare "$entity" owner "$(annotation "$entity" requested-by)" "$(claim_value "$claim" owner)"
  compare "$entity" databaseRef "$(annotation "$entity" database)" "$(claim_database "$claim")"
  compare "$entity" cloud "$(annotation "$entity" cloud)" "$(claim_label "$claim")"
  compare "$entity" namespace "$(annotation "$entity" team)" "$(claim_value "$claim" namespace)"
}

for claim in claims/*/*.yaml; do
  [ -e "$claim" ] || continue
  team=$(basename "$(dirname "$claim")")
  entity="backstage/catalog/resources/$team/$(basename "$claim")"
  if [ ! -f "$entity" ]; then
    echo "missing catalog entity $entity for $claim"
    status=1
    continue
  fi
  check_values "$claim" "$entity"
done

for entity in backstage/catalog/resources/*/*.yaml; do
  [ -e "$entity" ] || continue
  team=$(basename "$(dirname "$entity")")
  case "$team" in _*) continue ;; esac
  claim="claims/$team/$(basename "$entity")"
  if [ ! -f "$claim" ]; then
    echo "catalog entity $entity has no claim $claim"
    status=1
  fi
done

exit "$status"
