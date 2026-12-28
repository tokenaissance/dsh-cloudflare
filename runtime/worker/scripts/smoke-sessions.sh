#!/usr/bin/env bash
# Local smoke test for the /v1/sessions API (SessionDO) under `wrangler dev`.
#
# Uses wrangler.smoke.toml (no [[containers]]; see that file) and a throwaway
# --persist-to directory so every run starts with empty DO SQLite, then runs
# create -> append -> read -> list -> conflicting append -> lease acquire ->
# lease release and checks each status code.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

PORT="${PORT:-8787}"
BASE="http://127.0.0.1:${PORT}"
STATE="$(mktemp -d)"
LOG="$(mktemp)"
PID=""
cleanup() {
  if [ -n "$PID" ]; then kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fi
  rm -rf "$STATE" "$LOG"
}
trap cleanup EXIT

./node_modules/.bin/wrangler dev --config wrangler.smoke.toml --port "$PORT" \
  --ip 127.0.0.1 --persist-to "$STATE" >"$LOG" 2>&1 &
PID=$!

# The landing page needs auth too, so a 200 proves both the server and the
# dev-mode Access shortcut (cf-access-authenticated-user-email + x-dev-user).
ready=0
for _ in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 \
    -H 'cf-access-authenticated-user-email: dev@example.com' \
    -H 'x-dev-user: dev@example.com' "$BASE/" 2>/dev/null || true)
  if [ "$code" = 200 ]; then ready=1; break; fi
  kill -0 "$PID" 2>/dev/null || break
  sleep 0.5
done
if [ "$ready" != 1 ]; then
  echo "wrangler dev did not become ready"
  tail -50 "$LOG"
  exit 1
fi

fail=0
request() { # method path expected-status [json-body]
  local method=$1 path=$2 expected=$3 data=${4-}
  local out code body
  if [ -n "$data" ]; then
    out=$(curl -s -w '\n%{http_code}' --max-time 10 -X "$method" \
      -H 'cf-access-authenticated-user-email: dev@example.com' \
      -H 'x-dev-user: dev@example.com' -H 'content-type: application/json' \
      --data "$data" "$BASE$path") || { echo "curl failed: $method $path"; fail=1; return; }
  else
    out=$(curl -s -w '\n%{http_code}' --max-time 10 -X "$method" \
      -H 'cf-access-authenticated-user-email: dev@example.com' \
      -H 'x-dev-user: dev@example.com' "$BASE$path") || { echo "curl failed: $method $path"; fail=1; return; }
  fi
  code=${out##*$'\n'}
  body=${out%$'\n'*}
  printf '%-6s %-40s -> %s | %s\n' "$method" "$path" "$code" "$body"
  if [ "$code" != "$expected" ]; then
    echo "       expected $expected, got $code"
    fail=1
  fi
}

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/v1/sessions")
if [ "$code" != 401 ]; then echo "Expected HTTP 401 without credentials"; fail=1; fi
code=$(curl -s -o /dev/null -w '%{http_code}' -H 'cf-access-authenticated-user-email: other@example.com' -H 'x-dev-user: other@example.com' "$BASE/v1/sessions")
if [ "$code" != 403 ]; then echo "Expected HTTP 403 for another user"; fail=1; fi

request PUT /v1/sessions/s1 200 \
  '{"header":{"version":4,"id":"s1","createdAt":1,"isSeeded":false},"formatVersion":4}'
request PUT /v1/sessions/s1/lease 200 '{"owner":"writer-0000000000000001"}'
request PUT /v1/sessions/s1/lease 409 '{"owner":"writer-0000000000000002"}'
request POST /v1/sessions/s1/events 200 \
  '{"events":[{"type":"user/message","seq":0,"time":1,"data":{}}],"expectedNextSeq":0,"owner":"writer-0000000000000001","epoch":1}'
request GET '/v1/sessions/s1/events?from=0&limit=100' 200
request GET /v1/sessions 200
request POST /v1/sessions/s1/events 409 \
  '{"events":[{"type":"user/message","seq":1,"time":2,"data":{}}],"expectedNextSeq":0,"owner":"writer-0000000000000001","epoch":1}'
request POST /v1/sessions/s1/flush 204 '{"owner":"writer-0000000000000001","epoch":1}'
request DELETE '/v1/sessions/s1/lease?epoch=1&owner=writer-0000000000000001' 204
request PUT /v1/sessions/s1/lease 200 '{"owner":"writer-0000000000000002"}'
request POST /v1/sessions/s1/events 409 \
  '{"events":[{"type":"user/message","seq":1,"time":2,"data":{}}],"expectedNextSeq":1,"owner":"writer-0000000000000001","epoch":1}'
request DELETE '/v1/sessions/s1/lease?epoch=2&owner=writer-0000000000000002' 204

if [ "$fail" -ne 0 ]; then
  echo
  echo '--- wrangler log ---'
  tail -40 "$LOG"
  exit 1
fi
echo "smoke OK"
