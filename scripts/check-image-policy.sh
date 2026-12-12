#!/bin/bash
# Proves policies/verify-image-signatures.yaml admits what the scaffolded
# repository's CI produces and refuses everything else (ADR-0025, ADR-0029).
#
#   1. The real policy against real public images. The reference app v1 the
#      service template starts on is admitted, keyless signature and
#      CycloneDX attestation both, from Rekor (the pass path, ADR-0029). The
#      old nginx base and another unsigned digest are refused, and an image
#      signed by another project's workflow (Falco) is refused on the
#      signer, so the check is the identity, not only a signature.
#   2. A copy with Falco's identity: Falco now passes the signature rule and
#      is refused only for its missing CycloneDX SBOM, so the two rules are
#      enforced independently.
#   3. A copy with a local key in place of the keyless identity, against a
#      local registry holding three images that cosign v2.6.6 (the version
#      CI pins) wrote in the same tag scheme, none logged to Rekor: signed
#      (admitted by the signature rule, refused for no SBOM), unsigned
#      (refused on the signer), and signed with a CycloneDX attestation.
#      Kyverno 1.19.1 verifies the signature without a Rekor entry when
#      insecureIgnoreTlog is set, but not the attestation ("cosign bundle
#      verification failed"), so the attested image is refused too. That
#      expectation is pinned here: if a later Kyverno admits it, this check
#      fails and ADR-0029's note on the attestation pass path is revisited.
#      CI's keyless attestations are always logged to Rekor, so the pass
#      path is step 1's reference image instead.
#
# Needs kyverno, crane, docker, and network for step 1 and 2 (public.ecr.aws,
# Rekor, the Sigstore TUF root). Uses COSIGN if set, else downloads cosign
# v2.6.6 and checks its published SHA-256.
set -euo pipefail

cd "$(dirname "$0")/.."

policy=policies/verify-image-signatures.yaml
tests=policies/tests/verify-image-signatures
registry_image=registry:3@sha256:478f5cb50b0be69cec368703677c25cfc92f69b47dc35ad0d79f797f461f00d2
work=$(mktemp -d)
name=imgpolicy-$$
status=0

# shellcheck disable=SC2317,SC2329  # run by the EXIT trap
cleanup() {
  docker rm -f "$name" > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

fail() {
  echo "FAIL $1"
  status=1
}

cosign_bin() {
  if [ -n "${COSIGN:-}" ]; then
    echo "$COSIGN"
    return
  fi
  local os arch sum
  os=$(uname -s | tr '[:upper:]' '[:lower:]')
  arch=$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')
  case "$os-$arch" in
    linux-amd64) sum=5fa3aa8eb78b8bdb29f129ee080a7581b411fa2240e270174f8b0ce18ef78905 ;;
    darwin-arm64) sum=0f2d189dcedbd5da8025072ab7ba27d76687164bf5f60ea3601050cc173363e4 ;;
    *) echo "no pinned cosign checksum for $os-$arch; set COSIGN" >&2; exit 1 ;;
  esac
  curl -sSfL -o "$work/cosign" "https://github.com/sigstore/cosign/releases/download/v2.6.6/cosign-$os-$arch"
  echo "$sum  $work/cosign" | shasum -a 256 -c - > /dev/null
  chmod +x "$work/cosign"
  echo "$work/cosign"
}

# expect <policy> <claims> <name=pass|fail:message-fragment>...
expect() {
  local policy=$1 claims=$2 out
  shift 2
  out=$(kyverno apply "$policy" --resource "$claims" --crd-paths "$tests/crd.yaml" 2>&1 || true)
  for want in "$@"; do
    local claim=${want%%=*} result=${want#*=}
    local block
    block=$(printf '%s\n' "$out" | grep -A1 "WebService/$claim failed:" || true)
    case "$result" in
      pass)
        if [ -n "$block" ]; then fail "$claim refused: $(printf '%s' "$block" | tail -n 1)"; else echo "ok   $claim admitted"; fi ;;
      fail:*)
        if printf '%s' "$block" | grep -qF "${result#fail:}"; then
          echo "ok   $claim refused (${result#fail:})"
        else
          fail "$claim not refused for ${result#fail:}: ${block:-admitted}"
        fi ;;
    esac
  done
  if printf '%s\n' "$out" | grep -qE 'error: [1-9]'; then
    fail "policy errors: $(printf '%s\n' "$out" | grep -E 'error' | head -n 3)"
  fi
}

signer="must be signed"
sbom="CycloneDX SBOM"

echo "== real policy, public images"
expect "$policy" "$tests/resources.yaml" reference=pass "base=fail:$signer" "unsigned=fail:$signer" "other-signer=fail:$signer"

echo "== Falco's identity in place of the platform's"
python3 - "$policy" "$work/p-falco.yaml" <<'EOF'
import re, sys
s = open(sys.argv[1]).read()
pat = r"subjectRegExp: '\^https://github\\\.com/idp-platform-apps/.*?\$'"
assert re.search(pat, s), "signer pattern not found"
open(sys.argv[2], "w").write(re.sub(pat, r"subjectRegExp: '^https://github\\.com/falcosecurity/falco/\\.github/workflows/reusable_publish_docker\\.yaml@refs/tags/.*$'", s))
EOF
expect "$work/p-falco.yaml" "$tests/resources.yaml" "other-signer=fail:$sbom"

echo "== local key, local registry, cosign v2.6.6 tag scheme"
cosign=$(cosign_bin)
docker run -d --name "$name" -p 127.0.0.1::5000 "$registry_image" > /dev/null
port=$(docker port "$name" 5000/tcp | head -n 1 | sed 's/.*://')
reg=127.0.0.1:$port
until crane catalog "$reg" --insecure > /dev/null 2>&1; do sleep 1; done

# Three distinct single-layer images; nothing runs, only digests matter.
for img in attested signed unsigned; do
  printf '%s\n' "$img" > "$work/$img.txt"
  tar -cf "$work/$img.tar" -C "$work" "$img.txt"
  crane append --insecure -f "$work/$img.tar" -t "$reg/idp-platform-apps/team-demo.web-a:$img" > /dev/null
done
digest() { crane digest --insecure "$reg/idp-platform-apps/team-demo.web-a:$1"; }

(cd "$work" && COSIGN_PASSWORD='' "$cosign" generate-key-pair > /dev/null 2>&1)
cat > "$work/sbom.cdx.json" <<'EOF'
{"bomFormat": "CycloneDX", "specVersion": "1.6", "version": 1, "components": []}
EOF
for img in attested signed; do
  ref=$reg/idp-platform-apps/team-demo.web-a@$(digest "$img")
  COSIGN_PASSWORD='' "$cosign" sign --yes --key "$work/cosign.key" --tlog-upload=false \
    --allow-http-registry --new-bundle-format=false --use-signing-config=false "$ref" > /dev/null 2>&1
done
COSIGN_PASSWORD='' "$cosign" attest --yes --key "$work/cosign.key" --tlog-upload=false \
  --allow-http-registry --new-bundle-format=false --use-signing-config=false \
  --type cyclonedx --predicate "$work/sbom.cdx.json" \
  "$reg/idp-platform-apps/team-demo.web-a@$(digest attested)" > /dev/null 2>&1

python3 - "$policy" "$work/p-key.yaml" "$work/cosign.pub" "$reg" <<'EOF'
import re, sys
s = open(sys.argv[1]).read()
key = open(sys.argv[3]).read().strip().replace("\n", "\n              ")
keyless = re.search(r"        keyless:\n(?:          .*\n)+?        ctlog:\n          url: .*\n", s)
assert keyless, "keyless block not found"
s = s.replace(keyless.group(0), f"        key:\n          data: |\n              {key}\n        ctlog:\n          insecureIgnoreTlog: true\n")
s = s.replace('glob: "public.ecr.aws/*"', f'glob: "{sys.argv[4]}/*"')
open(sys.argv[2], "w").write(s)
EOF
for img in attested signed unsigned; do
  sed -e "s|IMAGE|$reg/idp-platform-apps/team-demo.web-a@$(digest "$img")|" -e "s|NAME|$img|" "$tests/local-claim.yaml.in"
done > "$work/local-claims.yaml"
expect "$work/p-key.yaml" "$work/local-claims.yaml" "attested=fail:$sbom" "signed=fail:$sbom" "unsigned=fail:$signer"

if [ "$status" -eq 0 ]; then
  echo "ok   image policy"
fi
exit $status
