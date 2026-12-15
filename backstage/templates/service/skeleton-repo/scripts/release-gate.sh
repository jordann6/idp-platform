#!/bin/sh
# Release gate: the image must start, migrate, report ready, and write and
# read a row against a fresh PostgreSQL 17 before CI signs it. An unsigned
# image is refused at admission, so an image that fails here can never be
# deployed. CI runs this on the digest it just pushed, so the bytes gated are
# the bytes signed.
#
# usage: scripts/release-gate.sh <image reference>
#
# The database is fresh, so this proves the release works, not that it
# upgrades a database holding the previous release's rows. The runtime's
# health check on healthPath (/healthz/ready) is what catches that on deploy.
set -eu

image=${1:?usage: scripts/release-gate.sh <image reference>}
postgres=postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67
run=gate-$$
network=$run
port=${GATE_PORT:-18080}

cleanup() {
  docker rm -f "$run-app" "$run-db" > /dev/null 2>&1 || true
  docker network rm "$network" > /dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "FAIL release gate: $1"
  echo "--- app log"
  docker logs "$run-app" 2>&1 | tail -n 50 || true
  exit 1
}

# ECR Public can take a few seconds to serve a just-pushed index's child
# manifests. The first run of team-data.orders-api got "no matching manifest
# for linux/amd64" two seconds after the push (2026-12-15), so pull with
# retries before running. A local image (the reference app check) is used as
# it is.
i=0
until docker image inspect "$image" > /dev/null 2>&1 || docker pull -q "$image" > /dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -le 8 ] || fail "cannot pull $image"
  sleep 15
done

docker network create "$network" > /dev/null
docker run -d --name "$run-db" --network "$network" \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=app "$postgres" > /dev/null
i=0
until docker exec "$run-db" pg_isready -U postgres -d app > /dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -le 60 ] || fail "PostgreSQL did not start"
  sleep 1
done

docker run -d --name "$run-app" --network "$network" -p "127.0.0.1:$port:8080" \
  -e DB_HOST="$run-db" -e DB_PORT=5432 -e DB_NAME=app -e DB_USER=postgres \
  -e DB_SSLMODE=disable "$image" > /dev/null

url=http://127.0.0.1:$port
i=0
until body=$(curl -fsS "$url/healthz/ready" 2> /dev/null); do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then
    fail "not ready after 60s: $(curl -sS "$url/healthz/ready" 2>&1 || true)"
  fi
  sleep 1
done
echo "ready: $body"

created=$(curl -fsS -H 'Content-Type: application/json' -d '{"name":"release-gate"}' "$url/items") \
  || fail "POST /items failed"
id=$(printf '%s' "$created" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
[ -n "$id" ] || fail "POST /items returned no id: $created"
curl -fsS "$url/items/$id" | grep -q '"name":"release-gate"' || fail "GET /items/$id did not return the row"
curl -fsS "$url/healthz/live" > /dev/null || fail "liveness failed"

echo "ok   release gate: $(curl -fsS "$url/" 2>/dev/null)"
