#!/usr/bin/env bash
# Every spec that needs a Redis Cluster (#1503, #1504), run against a plain cluster and a TLS one that announces its
# nodes by hostname, both started here with scripts/redis-cluster-docker.sh and removed on exit. The CI job "Redis
# Cluster specs" runs this; the specs skip without a cluster everywhere else.
#
#   scripts/redis-cluster-specs.sh      # needs Docker, openssl and the built libraries (nx run-many -t build)
#
# Environment:
#   REDIS_CLUSTER_PORT      first port of the plain cluster (default 7101)
#   REDIS_CLUSTER_TLS_PORT  first port of the TLS cluster (default 7111)
#   REDIS_CLUSTER_NAME      container name; the TLS cluster's gets -tls (default frontmcp-redis-cluster)
set -euo pipefail

cd "$(dirname "$0")/.."
PLAIN_PORT="${REDIS_CLUSTER_PORT:-7101}"
TLS_PORT="${REDIS_CLUSTER_TLS_PORT:-7111}"
NAME="${REDIS_CLUSTER_NAME:-frontmcp-redis-cluster}"
TLS_DIR="$(mktemp -d)"

cleanup() {
  REDIS_CLUSTER_NAME="$NAME" scripts/redis-cluster-docker.sh down
  REDIS_CLUSTER_NAME="$NAME-tls" scripts/redis-cluster-docker.sh down
  rm -rf "$TLS_DIR"
}
trap cleanup EXIT

# A CA of this run and a certificate for localhost, the name the TLS cluster announces
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=redis-cluster-specs-ca \
  -keyout "$TLS_DIR/ca.key" -out "$TLS_DIR/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj /CN=localhost -keyout "$TLS_DIR/redis.key" -out "$TLS_DIR/redis.csr" 2>/dev/null
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\n' >"$TLS_DIR/san.cnf"
openssl x509 -req -in "$TLS_DIR/redis.csr" -CA "$TLS_DIR/ca.crt" -CAkey "$TLS_DIR/ca.key" -CAcreateserial -days 1 \
  -extfile "$TLS_DIR/san.cnf" -out "$TLS_DIR/redis.crt" 2>/dev/null
# The redis user in the container reads the key through the mount
chmod 644 "$TLS_DIR/redis.key"
TLS_PASSWORD="$(openssl rand -hex 16)"

NODES="$(REDIS_CLUSTER_NAME="$NAME" REDIS_CLUSTER_PORT="$PLAIN_PORT" scripts/redis-cluster-docker.sh up |
  sed -n 's/^REDIS_CLUSTER_NODES=//p')"
REDIS_CLUSTER_NAME="$NAME-tls" REDIS_CLUSTER_PORT="$TLS_PORT" REDIS_CLUSTER_PASSWORD="$TLS_PASSWORD" \
  REDIS_CLUSTER_ANNOUNCE=localhost REDIS_CLUSTER_TLS_DIR="$TLS_DIR" scripts/redis-cluster-docker.sh up >/dev/null

# REDIS_CLUSTER_REQUIRED turns a spec that finds no cluster into a failure instead of a skip
export REDIS_CLUSTER_REQUIRED=1 REDIS_CLUSTER_NODES="$NODES"
export REDIS_CLUSTER_TLS_SEED="localhost:$TLS_PORT" REDIS_CLUSTER_TLS_CA="$TLS_DIR/ca.crt"
export REDIS_CLUSTER_TLS_PASSWORD="$TLS_PASSWORD" NODE_EXTRA_CA_CERTS="$TLS_DIR/ca.crt"
export TS_NODE_COMPILER_OPTIONS='{"moduleResolution":"node10","module":"commonjs","customConditions":null}'

# Each run must pass at least one test: a -t that stops matching would otherwise skip everything and pass
failed=()
run() {
  echo "::group::jest $*"
  if ! npx jest --ci --json --outputFile="$TLS_DIR/jest.json" "$@" ||
    ! node -e 'process.exit(require(process.argv[1]).numPassedTests > 0 ? 0 : 1)' "$TLS_DIR/jest.json"; then
    failed+=("$*")
  fi
  echo "::endgroup::"
}

run -c libs/auth/jest.config.cts libs/auth/src/session/__tests__/storage-authorization-store.redis-cluster.spec.ts
run -c libs/utils/jest.config.ts libs/utils/src/storage/__tests__/redis-cluster.spec.ts
run -c libs/sdk/jest.config.ts libs/sdk/src/job/__tests__/job-admission.redis-cluster.spec.ts
run -c plugins/plugin-remember/jest.config.ts plugins/plugin-remember/src/__tests__/remember.tls-cluster.spec.ts
run -c apps/e2e/demo-e2e-distributed/jest.e2e.config.ts --runInBand \
  apps/e2e/demo-e2e-distributed/e2e/redis-cluster.e2e.spec.ts
run -c apps/e2e/demo-e2e-distributed/jest.e2e.config.ts --runInBand \
  apps/e2e/demo-e2e-distributed/e2e/delete-in-flight.e2e.spec.ts -t 'on a Redis Cluster'
run -c apps/e2e/demo-e2e-local-auth/jest.e2e.config.ts --runInBand \
  apps/e2e/demo-e2e-local-auth/e2e/local-auth-token-storage-rows.e2e.spec.ts -t 'on a Redis Cluster'

if [ "${#failed[@]}" -gt 0 ]; then
  printf 'failed: jest %s\n' "${failed[@]}" >&2
  exit 1
fi
