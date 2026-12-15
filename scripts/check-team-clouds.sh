#!/bin/sh
# The clouds each team may claim on are written twice: as the default-cloud
# annotation on its Group in backstage/catalog/groups.yaml, which the
# templates read (ADR-0012), and as the allowed map in
# policies/restrict-team-clouds.yaml, which admission enforces (B6). Kyverno
# cannot read the catalog, so this keeps the two equal: every Group with a
# default cloud appears in the map with exactly that cloud, and the map names
# no team without a Group. Groups have no override list yet (ADR-0012), so a
# second cloud for a team starts by adding one there and teaching this check.
set -eu

cd "$(dirname "$0")/.."

groups=backstage/catalog/groups.yaml
policy=policies/restrict-team-clouds.yaml
status=0

# team cloud, one per line, from each Group carrying the annotation.
catalog=$(awk '
  /^---/ { name = ""; next }
  /^  name: / && name == "" { name = $2 }
  /platform\.jordandesigns\.io\/default-cloud:/ { print name, $2 }
' "$groups" | sort)

# team cloud[,cloud...], one per line, from between the policy markers.
admission=$(awk '
  /team-clouds:begin/ { on = 1; next }
  /team-clouds:end/ { on = 0 }
  on && /^ *'\''[a-z0-9-]+'\'' *: *\[/ {
    line = $0
    gsub(/[ '\'']/, "", line)
    sub(/,$/, "", line)
    split(line, kv, ":")
    gsub(/[][]/, "", kv[2])
    print kv[1], kv[2]
  }
' "$policy" | sort)

if [ -z "$catalog" ]; then
  echo "$groups: no Group carries platform.jordandesigns.io/default-cloud"
  status=1
fi
if [ -z "$admission" ]; then
  echo "$policy: no team entries between the team-clouds markers"
  status=1
fi

if [ "$catalog" != "$admission" ]; then
  echo "team clouds differ between $groups and $policy"
  work=$(mktemp -d)
  printf '%s\n' "$catalog" > "$work/catalog"
  printf '%s\n' "$admission" > "$work/policy"
  comm -23 "$work/catalog" "$work/policy" | sed 's/^/  catalog only: /'
  comm -13 "$work/catalog" "$work/policy" | sed 's/^/  policy only:  /'
  rm -rf "$work"
  status=1
fi

[ "$status" -eq 0 ] && echo "ok   team clouds ($(printf '%s\n' "$catalog" | wc -l | tr -d ' ') teams)"
exit "$status"
