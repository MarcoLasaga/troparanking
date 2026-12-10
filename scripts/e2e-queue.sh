#!/usr/bin/env bash
# Run the RANKED E2E suite as a serialized queue.
#
# Why: scripts/e2e-run.mjs starts one local Supabase stack and resets its database,
# so two Playwright runs cannot overlap. Every run takes the same flock lock used by
# the parallel rollout lanes.
#
# Usage:
#   ./scripts/e2e-queue.sh                  # every spec that exists
#   ./scripts/e2e-queue.sh collaboration    # only matching spec basenames
set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT"

LOCK=${E2E_QUEUE_LOCK:-/home/lance/.tmp/ranked-e2e.lock}

# A developer dev server often owns 5173. Pick an ephemeral free port unless the
# caller set one.
if [[ -z "${E2E_PORT:-}" ]]; then
  E2E_PORT=$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();})')
fi
export E2E_PORT
echo "[queue] using E2E_PORT=$E2E_PORT"

# Intended order. Later specs (bulk-add, first-run) appear automatically once authored.
DESKTOP=(
  e2e/smoke.spec.ts
  e2e/collaboration.spec.ts
  e2e/images.spec.ts
  e2e/auth.spec.ts
  e2e/access-control.spec.ts
  e2e/concurrency.spec.ts
  e2e/board-editing.spec.ts
  e2e/bulk-add.spec.ts
  e2e/first-run.spec.ts
)
MOBILE=(e2e/mobile.spec.ts)

filters=("$@")

matches() {
  ((${#filters[@]} == 0)) && return 0
  local spec=$1 f
  for f in "${filters[@]}"; do
    [[ "$spec" == *"$f"* ]] && return 0
  done
  return 1
}

collect() {
  local -n src=$1
  local -n dst=$2
  local spec
  for spec in "${src[@]}"; do
    [[ -f "$spec" ]] || continue
    matches "$spec" || continue
    dst+=("$spec")
  done
}

desktop=()
mobile=()
collect DESKTOP desktop
collect MOBILE mobile

if ((${#desktop[@]} == 0 && ${#mobile[@]} == 0)); then
  echo "[queue] no matching specs found" >&2
  exit 1
fi

run_locked() {
  if command -v flock >/dev/null 2>&1; then
    flock "$LOCK" "$@"
  else
    "$@"
  fi
}

status=0
[[ -f "$LOCK" ]] || mkdir -p "$(dirname "$LOCK")"

if ((${#desktop[@]})); then
  echo "[queue] desktop: ${desktop[*]}"
  run_locked node scripts/e2e-run.mjs local --workers=1 --project=desktop-chromium "${desktop[@]}" || status=$?
fi

if ((${#mobile[@]})); then
  echo "[queue] mobile: ${mobile[*]}"
  run_locked node scripts/e2e-run.mjs local --workers=1 \
    --project=mobile-chromium --project=mobile-webkit "${mobile[@]}" || status=$?
fi

exit "$status"
