#!/usr/bin/env bash
# The Cloudflare deploy gate (#1621): deploy a fixture to a real Cloudflare account under a name unique to the run,
# check the deployed Worker, and delete it.
#
#   cloudflare-gate.sh deploy-and-check decorated|edge
#   cloudflare-gate.sh teardown decorated edge
#
# Reads CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID from the environment and skips, successfully, when either is
# missing. Neither is ever printed. Needs the packages built (cli, sdk, edge, observability, plugin-skilled-openapi).
set -euo pipefail

command="${1:?usage: cloudflare-gate.sh deploy-and-check <fixture> | teardown <fixture>...}"
shift

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] || [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  echo "::notice::CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not set, so the Cloudflare deploy gate is skipped."
  exit 0
fi

root="$(git rev-parse --show-toplevel)"
gate_dir="$root/apps/e2e/demo-e2e-cloudflare/deploy-gate"
wrangler="$root/node_modules/.bin/wrangler"
work_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/cloudflare-gate"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
api="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"
export WRANGLER_SEND_METRICS=false
mkdir -p "$work_dir"

worker_name() {
  echo "fmcp-gate-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$1"
}

fixture_dir() {
  case "$1" in
    decorated) echo "$root/apps/e2e/demo-e2e-cloudflare/fixture" ;;
    edge) echo "$gate_dir/edge" ;;
    *) echo "unknown fixture: $1" >&2 && return 1 ;;
  esac
}

cloudflare_api() {
  curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$@"
}

wait_for_status() {
  local url="$1" expected="$2" body="${3:-}" status=""
  for _ in $(seq 1 45); do
    if [ -n "$body" ]; then
      status="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' \
        -H 'accept: application/json, text/event-stream' --data "$body" "$url" || true)"
    else
      status="$(curl -s -o /dev/null -w '%{http_code}' "$url" || true)"
    fi
    [ "$status" = "$expected" ] && return 0
    sleep 2
  done
  echo "::error::$url answered $status, not $expected, within 90 seconds"
  return 1
}

print_worker_logs() {
  local fixture="$1"
  echo "::group::Worker log tail ($fixture)"
  tail -n 300 "$work_dir/tail-$fixture.log" 2>/dev/null || echo "(no log tail)"
  echo "::endgroup::"
}

deploy_and_check() {
  local fixture="$1" name dir sessions_flag="" url upload compatibility_date tail_pid status=0
  name="$(worker_name "$fixture")"
  dir="$(fixture_dir "$fixture")"
  [ "$fixture" = "edge" ] && sessions_flag="--sessions"

  if [ "$fixture" = "decorated" ]; then
    (cd "$dir" && node "$root/libs/cli/dist/src/core/cli.js" build --target cloudflare)
  fi

  (cd "$dir" && "$wrangler" deploy --name "$name" --var NODE_ENV:production) 2>&1 | tee "$work_dir/deploy-$fixture.log"
  url="$(grep -oE 'https://[A-Za-z0-9.-]+\.workers\.dev' "$work_dir/deploy-$fixture.log" | head -n 1 || true)"
  if [ -z "$url" ]; then
    echo "::error::wrangler deploy printed no workers.dev URL for $name. Register a workers.dev subdomain on the test account."
    return 1
  fi
  upload="$(grep -E 'Total Upload' "$work_dir/deploy-$fixture.log" | head -n 1 | sed 's/^[[:space:]]*//' || true)"
  compatibility_date="$(cloudflare_api "$api/workers/scripts/$name/settings" | jq -r '.result.compatibility_date // "unknown"')"
  {
    echo "### Cloudflare deploy gate: $fixture"
    echo ""
    echo "| Worker | Upload | compatibility_date |"
    echo "|---|---|---|"
    echo "| \`$name\` | ${upload:-unknown} | \`$compatibility_date\` |"
    echo ""
  } >> "$summary"

  "$wrangler" tail "$name" --format pretty > "$work_dir/tail-$fixture.log" 2>&1 &
  tail_pid=$!
  sleep 5

  wait_for_status "$url/healthz" 200 || status=1
  if [ "$status" = 0 ]; then
    node "$gate_dir/check-deployed-worker.mjs" --url "$url" --phase without-secret $sessions_flag || status=1
  fi

  if [ "$status" = 0 ]; then
    local session_secret
    session_secret="$(openssl rand -hex 32)"
    echo "::add-mask::$session_secret"
    printf '%s' "$session_secret" | "$wrangler" secret put MCP_SESSION_SECRET --name "$name" > /dev/null
    unset session_secret
    local initialize='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"frontmcp-deploy-gate","version":"1.0.0"}}}'
    wait_for_status "$url/mcp" 200 "$initialize" || status=1
  fi
  if [ "$status" = 0 ]; then
    node "$gate_dir/check-deployed-worker.mjs" --url "$url" --phase with-secret $sessions_flag || status=1
  fi

  sleep 3
  kill "$tail_pid" 2>/dev/null || true
  if [ "$status" != 0 ]; then
    print_worker_logs "$fixture"
    echo "| Result | failed |" >> "$summary"
    return 1
  fi
  echo "All checks passed on \`$name\`." >> "$summary"
}

teardown() {
  local fixture name remaining
  for fixture in "$@"; do
    name="$(worker_name "$fixture")"
    if ! cloudflare_api "$api/workers/scripts/$name/settings" > /dev/null 2>&1; then
      echo "No Worker $name to delete"
      continue
    fi
    "$wrangler" delete --name "$name" --force || echo "::warning::Could not delete the Worker $name; delete it in the dashboard."
    remaining="$(cloudflare_api "$api/workers/durable_objects/namespaces?per_page=1000" |
      jq --arg name "$name" '[.result[] | select(.script == $name)] | length' || echo "unknown")"
    if [ "$remaining" != "0" ]; then
      echo "::warning::$remaining Durable Object namespace(s) of $name remain; delete them in the dashboard."
    fi
  done
}

case "$command" in
  deploy-and-check) deploy_and_check "${1:?fixture}" ;;
  teardown) teardown "$@" ;;
  *) echo "unknown command: $command" >&2 && exit 2 ;;
esac
