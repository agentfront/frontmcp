#!/usr/bin/env bash
# The Cloudflare deploy gate (#1621): deploy a fixture to a real Cloudflare account under a name unique to the run,
# check the deployed Worker, and delete everything the run created.
#
#   cloudflare-gate.sh deploy-and-check decorated|edge
#   cloudflare-gate.sh cleanup decorated edge     # this run's Workers, secrets and Durable Object namespaces
#   cloudflare-gate.sh cleanup-stale              # gate resources of earlier runs, older than 2 hours
#
# Every resource is named fmcp-gate-<run id>-<fixture>. GATE_RUN_ID defaults to <GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT>.
# Credentials: CLOUDFLARE_ACCOUNT_ID, and CLOUDFLARE_API_TOKEN or, with GATE_USE_WRANGLER_LOGIN=1, wrangler's own login.
# Without them the gate skips, successfully. Neither is ever printed.
# GATE_DRY_RUN=1 deploys with --dry-run, runs the checks under `wrangler dev`, and lists what cleanup would delete.
# Needs the packages built (cli, sdk, edge, observability, plugin-skilled-openapi).
set -euo pipefail

command="${1:?usage: cloudflare-gate.sh deploy-and-check <fixture> | cleanup <fixture>... | cleanup-stale}"
shift

root="$(git rev-parse --show-toplevel)"
gate_dir="$root/apps/e2e/demo-e2e-cloudflare/deploy-gate"
wrangler="$root/node_modules/.bin/wrangler"
work_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/cloudflare-gate"
summary="${GITHUB_STEP_SUMMARY:-$work_dir/summary.md}"
dry_run="${GATE_DRY_RUN:-0}"
name_prefix="fmcp-gate-"
run_prefix="$name_prefix${GATE_RUN_ID:-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}}-"
stale_after_seconds=7200
local_port=8797
export WRANGLER_SEND_METRICS=false
mkdir -p "$work_dir"

if [ "$dry_run" != 1 ]; then
  if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ] ||
    { [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && [ "${GATE_USE_WRANGLER_LOGIN:-0}" != 1 ]; }; then
    echo "::notice::CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not set, so the Cloudflare deploy gate is skipped."
    exit 0
  fi
  api="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"
  if [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
    bearer_token="$CLOUDFLARE_API_TOKEN"
  else
    bearer_token="$("$wrangler" auth token 2> /dev/null | tail -n 1 | tr -d '[:space:]')"
  fi
  [ -n "${GITHUB_ACTIONS:-}" ] && echo "::add-mask::$bearer_token"
fi

worker_name() {
  echo "$run_prefix$1"
}

fixture_dir() {
  case "$1" in
    decorated) echo "$root/apps/e2e/demo-e2e-cloudflare/fixture" ;;
    edge) echo "$gate_dir/edge" ;;
    *) echo "unknown fixture: $1" >&2 && return 1 ;;
  esac
}

# The token travels in a header file descriptor, never on the command line.
cloudflare_api() {
  curl -fsS --header @<(printf 'Authorization: Bearer %s\n' "$bearer_token") "$@"
}

record() {
  echo "$1" >> "$work_dir/cleanup-$run_prefix.log"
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

print_log() {
  local title="$1" file="$2" hide="${3:-}"
  echo "::group::$title"
  if [ -n "$hide" ]; then sed "s/$hide/***/g" "$file" | tail -n 300; else tail -n 300 "$file"; fi 2> /dev/null ||
    echo "(no log)"
  echo "::endgroup::"
}

run_checks() {
  local url="$1" phase="$2" sessions_flag="$3"
  # shellcheck disable=SC2086 # sessions_flag is empty or one flag
  node "$gate_dir/check-deployed-worker.mjs" --url "$url" --phase "$phase" $sessions_flag
}

# Dry run: the checks run against `wrangler dev`, first without the secret, then with a random one.
check_locally() {
  local fixture="$1" dir="$2" sessions_flag="$3" secret dev_pid status=0 url="http://127.0.0.1:$local_port"
  secret="$(openssl rand -hex 32)"
  for phase in without-secret with-secret; do
    local vars=(--var NODE_ENV:production)
    [ "$phase" = with-secret ] && vars+=(--var "MCP_SESSION_SECRET:$secret")
    (cd "$dir" && exec "$wrangler" dev --port "$local_port" --ip 127.0.0.1 "${vars[@]}") > "$work_dir/dev-$fixture.log" 2>&1 &
    dev_pid=$!
    if wait_for_status "$url/healthz" 200; then
      run_checks "$url" "$phase" "$sessions_flag" || status=1
    else
      status=1
    fi
    kill "$dev_pid" 2> /dev/null || true
    wait "$dev_pid" 2> /dev/null || true
    rm -rf "$dir/.wrangler"
    if [ "$status" != 0 ]; then
      print_log "wrangler dev log ($fixture)" "$work_dir/dev-$fixture.log" "$secret"
      return 1
    fi
  done
}

check_deployed() {
  local fixture="$1" name="$2" url="$3" sessions_flag="$4" tail_pid status=0 session_secret
  "$wrangler" tail "$name" --format pretty > "$work_dir/tail-$fixture.log" 2>&1 &
  tail_pid=$!
  sleep 5

  wait_for_status "$url/healthz" 200 || status=1
  [ "$status" = 0 ] && { run_checks "$url" without-secret "$sessions_flag" || status=1; }
  if [ "$status" = 0 ]; then
    session_secret="$(openssl rand -hex 32)"
    [ -n "${GITHUB_ACTIONS:-}" ] && echo "::add-mask::$session_secret"
    printf '%s' "$session_secret" | "$wrangler" secret put MCP_SESSION_SECRET --name "$name" > /dev/null
    unset session_secret
    local initialize='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"frontmcp-deploy-gate","version":"1.0.0"}}}'
    wait_for_status "$url/mcp" 200 "$initialize" || status=1
  fi
  [ "$status" = 0 ] && { run_checks "$url" with-secret "$sessions_flag" || status=1; }

  sleep 3
  kill "$tail_pid" 2> /dev/null || true
  [ "$status" = 0 ] || print_log "Worker log tail ($fixture)" "$work_dir/tail-$fixture.log"
  return "$status"
}

deploy_and_check() {
  local fixture="$1" name dir sessions_flag="" url upload compatibility_date status=0
  name="$(worker_name "$fixture")"
  dir="$(fixture_dir "$fixture")"
  [ "$fixture" = "edge" ] && sessions_flag="--sessions"

  if [ "$fixture" = "decorated" ]; then
    (cd "$dir" && node "$root/libs/cli/dist/src/core/cli.js" build --target cloudflare)
  fi

  local deploy_flags=(--name "$name" --var NODE_ENV:production)
  [ "$dry_run" = 1 ] && deploy_flags+=(--dry-run --outdir "$work_dir/dry-run-$fixture")
  (cd "$dir" && "$wrangler" deploy "${deploy_flags[@]}") 2>&1 | tee "$work_dir/deploy-$fixture.log"
  upload="$(grep -E 'Total Upload' "$work_dir/deploy-$fixture.log" | head -n 1 | sed 's/^[[:space:]]*//' || true)"

  if [ "$dry_run" = 1 ]; then
    compatibility_date="$(grep -E '^compatibility_date' "$dir/wrangler.toml" | head -n 1 | cut -d'"' -f2)"
    check_locally "$fixture" "$dir" "$sessions_flag" || status=1
  else
    url="$(grep -oE 'https://[A-Za-z0-9.-]+\.workers\.dev' "$work_dir/deploy-$fixture.log" | head -n 1 || true)"
    compatibility_date="$(cloudflare_api "$api/workers/scripts/$name/settings" | jq -r '.result.compatibility_date // "unknown"')"
    if [ -z "$url" ]; then
      echo "::error::wrangler deploy printed no workers.dev URL for $name. Register a workers.dev subdomain on the account."
      status=1
    else
      check_deployed "$fixture" "$name" "$url" "$sessions_flag" || status=1
    fi
  fi

  {
    echo "### Cloudflare deploy gate: $fixture$([ "$dry_run" = 1 ] && echo ' (dry run)')"
    echo ""
    echo "| Worker | Upload | compatibility_date | Result |"
    echo "|---|---|---|---|"
    echo "| \`$name\` | ${upload:-unknown} | \`${compatibility_date:-unknown}\` | $([ "$status" = 0 ] && echo passed || echo failed) |"
    echo ""
  } >> "$summary"
  return "$status"
}

scripts_with_prefix() {
  cloudflare_api "$api/workers/scripts" | jq -r --arg prefix "$1" '.result[] | select(.id | startswith($prefix)) | .id'
}

namespaces_with_prefix() {
  cloudflare_api "$api/workers/durable_objects/namespaces?per_page=1000" |
    jq -r --arg prefix "$1" '.result[] | select((.script // "") | startswith($prefix)) | "\(.id) \(.script) \(.class)"'
}

# Deletes a Worker's secrets, then the Worker with force, which deletes its Durable Object namespaces.
delete_worker() {
  local name="$1" secret
  if ! cloudflare_api "$api/workers/scripts/$name/settings" > /dev/null 2>&1; then return 0; fi
  for secret in $(cloudflare_api "$api/workers/scripts/$name/secrets" | jq -r '.result[].name'); do
    cloudflare_api -X DELETE "$api/workers/scripts/$name/secrets/$secret" > /dev/null &&
      record "secret $secret on $name"
  done
  cloudflare_api -X DELETE "$api/workers/scripts/$name?force=true" > /dev/null && record "worker $name"
}

delete_namespaces() {
  local id script class
  while read -r id script class; do
    [ -n "$id" ] || continue
    cloudflare_api -X DELETE "$api/workers/durable_objects/namespaces/$id" > /dev/null &&
      record "durable object namespace $id ($script $class)"
  done < <(namespaces_with_prefix "$1")
}

verify_nothing_left() {
  local prefix="$1" left
  left="$(
    scripts_with_prefix "$prefix" | sed 's/^/worker /'
    namespaces_with_prefix "$prefix" | sed 's/^/durable object namespace /'
  )"
  if [ -n "$left" ]; then
    echo "::error::Cloudflare resources with the prefix $prefix remain:"
    echo "$left"
    return 1
  fi
  echo "Nothing with the prefix $prefix remains."
}

cleanup() {
  local fixture deleted
  if [ "$dry_run" = 1 ]; then
    for fixture in "$@"; do
      echo "Dry run: would delete the Worker $(worker_name "$fixture"), its secret MCP_SESSION_SECRET and its Durable Object namespaces"
    done
    echo "Dry run: would then verify that no Worker or Durable Object namespace with the prefix $run_prefix remains"
    return 0
  fi
  rm -f "$work_dir/cleanup-$run_prefix.log"
  for fixture in "$@"; do delete_worker "$(worker_name "$fixture")"; done
  delete_namespaces "$run_prefix"
  deleted="$(paste -sd ';' "$work_dir/cleanup-$run_prefix.log" 2> /dev/null || true)"
  echo "Deleted: ${deleted:-nothing}"
  verify_nothing_left "$run_prefix"
}

cleanup_stale() {
  [ "$dry_run" = 1 ] && { echo "Dry run: would delete gate Workers older than 2 hours with the prefix $name_prefix"; return 0; }
  local name cutoff
  cutoff=$(($(date +%s) - stale_after_seconds))
  for name in $(cloudflare_api "$api/workers/scripts" | jq -r --arg prefix "$name_prefix" --argjson cutoff "$cutoff" \
    '.result[] | select((.id | startswith($prefix)) and ((.created_on | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) < $cutoff)) | .id'); do
    echo "Deleting the stale Worker $name"
    delete_worker "$name"
  done
  # Namespaces whose Worker is gone are leftovers whatever their age.
  local live
  live="$(scripts_with_prefix "$name_prefix")"
  while read -r id script class; do
    [ -n "$id" ] || continue
    if ! grep -qx "$script" <<< "$live"; then
      echo "Deleting the stale Durable Object namespace $id ($script $class)"
      cloudflare_api -X DELETE "$api/workers/durable_objects/namespaces/$id" > /dev/null || true
    fi
  done < <(namespaces_with_prefix "$name_prefix")
}

case "$command" in
  deploy-and-check) deploy_and_check "${1:?fixture}" ;;
  cleanup) cleanup "$@" ;;
  cleanup-stale) cleanup_stale ;;
  *) echo "unknown command: $command" >&2 && exit 2 ;;
esac
