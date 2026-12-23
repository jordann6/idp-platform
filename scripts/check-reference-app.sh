#!/bin/bash
# Checks the reference app the service template scaffolds (ADR-0029) in all
# three releases: v1 is backstage/templates/service/skeleton-repo, and v2 and
# v2-broken are that tree with reference-app/<release> copied over it.
#
#   1. Each release's tests pass against PostgreSQL 17, v2-broken included,
#      because the bug it carries is one CI on an empty database cannot see.
#   2. Each release's image builds and passes the scaffolded repository's own
#      release gate (scripts/release-gate.sh), v2-broken included, for the
#      same reason.
#   3. On a database holding v1 rows, v2 migrates, and v1 still serves on the
#      v2 schema, so a rollback needs no data rollback.
#   4. On a database holding v1 rows, v2-broken's migration fails with 23502,
#      its server reports unready with that reason, and v1 still serves,
#      because the failed migration rolled back.
#   5. On a database v2 has already migrated, v2-broken still fails with
#      23502 and leaves v2's schema as it was, so B3 can run after B2 (its
#      migration has its own key, not v2's).
#
# Needs dotnet (the SDK in global.json) and docker. Pulls the pinned
# PostgreSQL, SDK, and runtime images on first use.
set -euo pipefail

cd "$(dirname "$0")/.."

skeleton=backstage/templates/service/skeleton-repo
postgres=$(sed -n 's/^postgres=//p' "$skeleton/scripts/release-gate.sh")
work=$(mktemp -d)
net=refcheck-$$
status=0

# shellcheck disable=SC2317,SC2329  # run by the EXIT trap
cleanup() {
  docker ps -aq --filter "label=refcheck=$$" | xargs -r docker rm -f > /dev/null 2>&1 || true
  docker network rm "$net" > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

fail() {
  echo "FAIL $1"
  status=1
}

tree() {
  local release=$1 dir=$work/$1
  mkdir -p "$dir"
  (cd "$skeleton" && tar --exclude bin --exclude obj -cf - .) | tar -xf - -C "$dir"
  if [ "$release" != v1 ]; then
    cp -R "reference-app/$release/." "$dir/"
  fi
  echo "$dir"
}

docker network create "$net" > /dev/null
docker run -d --label "refcheck=$$" --name "$net-db" --network "$net" -p 127.0.0.1::5432 \
  -e POSTGRES_HOST_AUTH_METHOD=trust "$postgres" > /dev/null
until docker exec "$net-db" pg_isready -U postgres > /dev/null 2>&1; do sleep 1; done
pg_port=$(docker port "$net-db" 5432/tcp | head -n 1 | sed 's/.*://')

psql() {
  docker exec "$net-db" psql -U postgres -v ON_ERROR_STOP=1 -qtA "$@"
}

for release in v1 v2 v2-broken; do
  dir=$(tree "$release")
  # From inside the tree, where its global.json selects the test runner.
  if (cd "$dir" && DB_HOST=127.0.0.1 DB_PORT=$pg_port DB_USER=postgres DB_NAME=postgres \
    dotnet test --project tests/App.Tests -c Release) > "$work/$release.test.log" 2>&1; then
    echo "ok   $release tests ($(sed -n 's/^ *succeeded: //p' "$work/$release.test.log") passed)"
  else
    fail "$release tests"
    grep -E 'error|failed|Assert' "$work/$release.test.log" | head -n 20 | sed 's/^/  /'
  fi

  if ! docker buildx build --load -t "refcheck:$release" "$dir" > "$work/$release.build.log" 2>&1; then
    fail "$release image build"
    tail -n 20 "$work/$release.build.log" | sed 's/^/  /'
    continue
  fi

  if GATE_PORT=$((18080 + RANDOM % 1000)) "$dir/scripts/release-gate.sh" "refcheck:$release" > "$work/$release.gate.log" 2>&1; then
    echo "ok   $release release gate"
  else
    fail "$release release gate"
    sed 's/^/  /' "$work/$release.gate.log"
  fi
done

# run_app <name> <release> <database> [args]: a container on the check network.
run_app() {
  local name=$1 release=$2 db=$3
  shift 3
  docker run --label "refcheck=$$" --name "$net-$name" --network "$net" \
    -e DB_HOST="$net-db" -e DB_PORT=5432 -e DB_NAME="$db" -e DB_USER=postgres -e DB_SSLMODE=disable \
    "$@"
}

# ready_body <name>: the readiness answer of a running app container, after
# up to 30 seconds. The image has no curl, so the probe runs from the
# PostgreSQL container, which shares the network and has busybox wget.
ready_body() {
  local body _
  for _ in $(seq 1 30); do
    body=$(docker exec "$net-db" wget -qO- -T 2 "http://$net-$1:8080/healthz/ready" 2>&1 || true)
    case "$body" in *'"status":"ready"'*) echo "$body"; return 0 ;; esac
    sleep 1
  done
  docker exec "$net-db" sh -c "wget -S -qO- -T 2 http://$net-$1:8080/healthz/ready 2>&1" || true
}

seed_v1() {
  psql -c "CREATE DATABASE $1"
  run_app "migrate-$1" v1 "$1" --rm "refcheck:v1" migrate > /dev/null
  psql -d "$1" -c "INSERT INTO items (name) VALUES ('from-v1'), ('also-from-v1')"
}

# 3. v1 rows, then v2, then v1 again on the v2 schema.
if docker image inspect refcheck:v2 > /dev/null 2>&1; then
  seed_v1 upgrade
  if run_app migrate-v2 v2 upgrade --rm refcheck:v2 migrate > "$work/v2.migrate.log" 2>&1; then
    echo "ok   v2 migrates a database holding v1 rows ($(tr -d '\n' < "$work/v2.migrate.log"))"
  else
    fail "v2 migration on v1 rows"
    sed 's/^/  /' "$work/v2.migrate.log"
  fi
  run_app rollback v1 upgrade -d refcheck:v1 > /dev/null
  body=$(ready_body rollback)
  if [[ $body == *'"status":"ready"'*'"release":"v1"'* ]] \
    && docker exec "$net-db" wget -qO- "http://$net-rollback:8080/items" | grep -q from-v1; then
    echo "ok   v1 serves its rows on the v2 schema (rollback needs no data rollback)"
  else
    fail "v1 after v2 migration: $body"
    docker logs "$net-rollback" 2>&1 | tail -n 20 | sed 's/^/  /'
  fi
fi

# 4. v1 rows, then v2-broken.
if docker image inspect refcheck:v2-broken > /dev/null 2>&1; then
  seed_v1 broken
  if run_app migrate-broken v2-broken broken --rm refcheck:v2-broken migrate > "$work/broken.migrate.log" 2>&1; then
    fail "v2-broken migrated a database holding v1 rows; it must not"
  elif grep -q 23502 "$work/broken.migrate.log"; then
    echo "ok   v2-broken's migration fails on v1 rows (23502)"
  else
    fail "v2-broken failed without 23502"
    sed 's/^/  /' "$work/broken.migrate.log"
  fi

  run_app broken v2-broken broken -d refcheck:v2-broken > /dev/null
  sleep 5
  body=$(docker exec "$net-db" sh -c "wget -qO- -T 2 http://$net-broken:8080/healthz/ready 2>&1" || true)
  live=$(docker exec "$net-db" wget -qO- -T 2 "http://$net-broken:8080/healthz/live" 2>&1 || true)
  logs=$(docker logs "$net-broken" 2>&1)
  if [[ $body != *'"status":"ready"'* && $live == *'"status":"live"'* && $logs == *23502* ]]; then
    echo "ok   v2-broken stays live but unready, and logs why"
  else
    fail "v2-broken server: ready=$body live=$live"
    printf '%s\n' "$logs" | tail -n 20 | sed 's/^/  /'
  fi

  if [ "$(psql -d broken -c "SELECT count(*) FROM schema_migrations WHERE version LIKE '0003%'")" = 0 ] \
    && [ "$(psql -d broken -c "SELECT count(*) FROM information_schema.columns WHERE table_name = 'items' AND column_name = 'note'")" = 0 ]; then
    echo "ok   v2-broken's failed migration left the v1 schema as it was"
  else
    fail "v2-broken's failed migration changed the schema"
  fi

  run_app recover v1 broken -d refcheck:v1 > /dev/null
  body=$(ready_body recover)
  if [[ $body == *'"status":"ready"'*'"release":"v1"'* ]]; then
    echo "ok   v1 serves again after the broken release (rollback)"
  else
    fail "v1 after v2-broken: $body"
  fi
fi

# 5. v1 rows, then v2, then v2-broken (B3 after B2).
if docker image inspect refcheck:v2 > /dev/null 2>&1 && docker image inspect refcheck:v2-broken > /dev/null 2>&1; then
  seed_v1 afterv2
  run_app migrate-afterv2 v2 afterv2 --rm refcheck:v2 migrate > /dev/null
  if run_app migrate-afterv2-broken v2-broken afterv2 --rm refcheck:v2-broken migrate > "$work/afterv2.migrate.log" 2>&1; then
    fail "v2-broken migrated a database v2 had migrated; it must not"
  elif grep -q 23502 "$work/afterv2.migrate.log"; then
    echo "ok   v2-broken's migration fails after v2 too (23502)"
  else
    fail "v2-broken after v2 failed without 23502"
    sed 's/^/  /' "$work/afterv2.migrate.log"
  fi
  if [ "$(psql -d afterv2 -c "SELECT count(*) FROM schema_migrations WHERE version LIKE '0003%'")" = 0 ] \
    && [ "$(psql -d afterv2 -c "SELECT is_nullable FROM information_schema.columns WHERE table_name = 'items' AND column_name = 'note'")" = YES ]; then
    echo "ok   v2-broken's failed migration left v2's schema as it was"
  else
    fail "v2-broken's failed migration changed v2's schema"
  fi
fi

if [ "$status" -eq 0 ]; then
  echo "ok   reference app"
fi
exit $status
