#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-8791}"
STATE="$(mktemp -d)"
LOG="$(mktemp)"
PID=""
cleanup() {
  if [ -n "$PID" ]; then kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fi
  rm -rf "$STATE" "$LOG"
}
trap cleanup EXIT
./node_modules/.bin/wrangler dev --config wrangler.egress-test.toml --port "$PORT" --ip 127.0.0.1 --persist-to "$STATE" >"$LOG" 2>&1 &
PID=$!
for _ in $(seq 1 360); do
  if grep -q 'Ready on' "$LOG"; then break; fi
  if ! kill -0 "$PID" 2>/dev/null; then tail -40 "$LOG"; exit 1; fi
  sleep 1
done
if ! grep -q 'Ready on' "$LOG"; then tail -40 "$LOG"; exit 1; fi
status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "http://127.0.0.1:$PORT/public-token")"
if [ "$status" != 401 ]; then echo "The public token check did not return 401."; exit 1; fi
if ! result="$(curl -fsS --max-time 180 "http://127.0.0.1:$PORT/")"; then tail -40 "$LOG"; exit 1; fi
printf '%s\n' "$result" | node -e '
let data = "";
process.stdin.on("data", chunk => data += chunk);
process.stdin.on("end", () => {
  const result = JSON.parse(data);
  for (const name of ["deepseek", "npm", "github", "http", "tcp"]) {
    const item = result[name];
    if (!item || item.exitCode !== 0 || !/^[2-5][0-9]{2}$/.test(item.status)) throw new Error(`${name} is not reachable.`);
  }
  if (result.internal?.exitCode !== 0 || result.internal?.status !== "200") throw new Error("The internal API is not reachable.");
  console.log("Container egress check passed.");
  console.log(JSON.stringify(result));
});'
