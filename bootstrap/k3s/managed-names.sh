#!/usr/bin/env bash
# ADR-0028: prints kind, namespace, name and external name of every Crossplane
# managed resource, one per line, sorted. Each kind is read at its CRD's
# storage version, so no conversion webhook is called. During a restore the
# providers that serve those webhooks are held at zero, and kubectl get managed
# fails for any kind whose preferred version differs from the stored one
# (2026-12-09, the GCP Bucket). Fails if the API cannot be read.
#
# Usage: managed-names.sh <kubectl command words...>
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $0 kubectl [flags...]" >&2
  exit 2
fi

"$@" get --raw /readyz >/dev/null

"$@" get crd -o json | python3 -c '
import json, sys
for crd in json.load(sys.stdin)["items"]:
    spec = crd["spec"]
    if "managed" not in spec["names"].get("categories", []):
        continue
    storage = next(v["name"] for v in spec["versions"] if v.get("storage"))
    print(spec["names"]["plural"] + "." + storage + "." + spec["group"])
' | while read -r resource; do
  "$@" get "$resource" -A --no-headers \
    -o 'custom-columns=KIND:.kind,NAMESPACE:.metadata.namespace,NAME:.metadata.name,EXTERNAL:.metadata.annotations.crossplane\.io/external-name'
done | sort
