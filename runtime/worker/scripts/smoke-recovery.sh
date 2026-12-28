#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-8788}"
BASE="http://127.0.0.1:${PORT}"
STATE="$(mktemp -d)"
LOG="$(mktemp)"
PID=""
cleanup() {
  if [ -n "$PID" ]; then kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fi
  rm -rf "$STATE" "$LOG"
}
trap cleanup EXIT
start_worker() {
  ./node_modules/.bin/wrangler dev --config wrangler.smoke.toml --port "$PORT" --ip 127.0.0.1 --persist-to "$STATE" >"$LOG" 2>&1 &
  PID=$!
  for _ in $(seq 1 120); do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 -H 'cf-access-authenticated-user-email: dev@example.com' -H 'x-dev-user: dev@example.com' "$BASE/" || true)
    if [ "$code" = 200 ]; then return 0; fi
    kill -0 "$PID" 2>/dev/null || break
    sleep 0.5
  done
  tail -30 "$LOG"
  return 1
}
start_worker
DSH_TEST_URL="$BASE" node --experimental-transform-types ../tests/session-recovery.ts write-crash
kill "$PID"
wait "$PID" || true
PID=""
sleep 31
start_worker
DSH_TEST_URL="$BASE" node --experimental-transform-types ../tests/session-recovery.ts read
