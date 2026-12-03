#!/usr/bin/env bash
# Run the Cloudflare deploy gate (#1621) from a workstation: build, deploy both fixtures, check them, and delete
# everything the run created, also on failure and Ctrl-C. Uses wrangler's own login (`npx wrangler login`).
#
#   CLOUDFLARE_ACCOUNT_ID=<32-character account id> scripts/cloudflare-deploy-gate.sh [--dry-run] [--skip-build]
#
# --dry-run uploads nothing: `wrangler deploy --dry-run`, the checks under `wrangler dev`, and a list of what cleanup
# would delete. No token or secret is printed.
set -euo pipefail

dry_run=0
skip_build=0
for argument in "$@"; do
  case "$argument" in
    --dry-run) dry_run=1 ;;
    --skip-build) skip_build=1 ;;
    *) echo "unknown option: $argument" >&2 && exit 2 ;;
  esac
done

if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  echo "Set CLOUDFLARE_ACCOUNT_ID to the id of the test account, explicitly; the gate never picks an account itself." >&2
  exit 2
fi
if ! [[ "$CLOUDFLARE_ACCOUNT_ID" =~ ^[0-9a-f]{32}$ ]]; then
  echo "CLOUDFLARE_ACCOUNT_ID must be exactly one account id: 32 lowercase hexadecimal characters." >&2
  exit 2
fi

root="$(git rev-parse --show-toplevel)"
gate="$root/apps/e2e/demo-e2e-cloudflare/deploy-gate/cloudflare-gate.sh"
GATE_RUN_ID="local$(date +%s)"
export GATE_RUN_ID
export GATE_DRY_RUN="$dry_run"
export GATE_USE_WRANGLER_LOGIN=1
export RUNNER_TEMP="${TMPDIR:-/tmp}/cloudflare-gate-$GATE_RUN_ID"
fixtures=(decorated edge)

if [ "$dry_run" != 1 ] && ! "$root/node_modules/.bin/wrangler" whoami > /dev/null 2>&1; then
  echo "wrangler is not logged in: run npx wrangler login first." >&2
  exit 2
fi

# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup_on_exit() {
  local status=$?
  trap - EXIT INT TERM
  echo "Cleaning up the resources of run $GATE_RUN_ID..."
  "$gate" cleanup "${fixtures[@]}" || status=1
  exit "$status"
}
trap cleanup_on_exit EXIT
trap 'exit 130' INT TERM

if [ "$skip_build" != 1 ]; then
  (cd "$root" && npx nx run-many -t build -p cli sdk edge observability plugin-skilled-openapi --parallel=3)
fi

status=0
for fixture in "${fixtures[@]}"; do
  "$gate" deploy-and-check "$fixture" || status=1
done
cat "$RUNNER_TEMP/cloudflare-gate/summary.md" 2> /dev/null || true
exit "$status"
