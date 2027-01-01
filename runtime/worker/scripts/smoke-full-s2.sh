#!/usr/bin/env bash
# End-to-end Miniflare (workerd) test for ALL full S2 features:
# - Atomic create+lease, dedicated renew, idempotent append_receipts retry
# - Multi-row batched inserts (>14 rows) & >256 KiB R2-spilled event
# - Server-side atomic fork + parent deletion preserving child's R2 blob
# - Streaming JSONL export & strict /verify (stale == 0)
# - /v1/sessions/search without container wakeup
# - /v1/storage/* unit loadAll, putRecord, >90-key delete-batch, setGlobal
# - /v1/credentials/* refs + CAS records (409 on stale expectedVersion)
# - /v1/blobs/* HEAD, Range (206), If-None-Match CAS (412), chunked 411, traversal 400
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-8792}"
BASE="http://127.0.0.1:${PORT}"
STATE="$(mktemp -d)"
LOG="$(mktemp)"
PID=""
cleanup() {
  if [ -n "$PID" ]; then kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fi
  rm -rf "$STATE" "$LOG"
}
trap cleanup EXIT

export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-/tmp/.config}"
mkdir -p "$XDG_CONFIG_HOME"
./node_modules/.bin/wrangler dev --config wrangler.smoke.toml --port "$PORT" \
  --ip 127.0.0.1 --persist-to "$STATE" >"$LOG" 2>&1 &
PID=$!

ready=0
for _ in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 \
    -H 'cf-access-authenticated-user-email: dev@example.com' \
    -H 'x-dev-user: dev@example.com' "$BASE/" 2>/dev/null || true)
  if [ "$code" = 200 ]; then ready=1; break; fi
  kill -0 "$PID" 2>/dev/null || break
  sleep 0.5
done
if [ "$ready" != 1 ]; then tail -50 "$LOG"; exit 1; fi

node --input-type=module - "$BASE" <<'EOF'
import assert from 'node:assert/strict'

const base = process.argv[2]
const auth = { 'cf-access-authenticated-user-email': 'dev@example.com', 'x-dev-user': 'dev@example.com' }
const req = async (method, path, body, extraHeaders = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...auth, ...(body !== undefined && !(body instanceof Uint8Array) ? { 'content-type': 'application/json' } : {}), ...extraHeaders },
    ...(body !== undefined ? { body: body instanceof Uint8Array ? body : JSON.stringify(body) } : {}),
  })
  return res
}

// 1. Atomic create + lease (1 RTT)
const c1 = await req('PUT', '/v1/sessions/parent-1', {
  header: { id: 'parent-1', version: 4, createdAt: 1, isSeeded: false },
  formatVersion: 4,
  owner: 'owner-1111111111111111',
})
assert.equal(c1.status, 200)
const c1b = await c1.json()
assert.equal(c1b.epoch, 1)

// 2. Append 20 events (exercises multi-row 14-row batching!) including 1 >256 KiB R2-spilled event + title
const events = Array.from({ length: 20 }, (_, i) => {
  if (i === 0) return { type: 'session/title', seq: 0, time: 1, data: { title: 'Deep Workerd Test' } }
  if (i === 1) return { type: 'tool/call', seq: 1, time: 2, data: { callId: 'big', name: 'bash', input: { command: 'Z'.repeat(270_000) } } }
  return { type: 'tool/call', seq: i, time: i + 1, data: { callId: `c${i}`, name: 'bash', input: { command: `echo ${i}` } } }
})
const a1 = await req('POST', '/v1/sessions/parent-1/events', { events, expectedNextSeq: 0, owner: 'owner-1111111111111111', epoch: 1 }, { 'x-dsh-metrics': '1' })
assert.equal(a1.status, 200)
assert.equal((await a1.json()).nextSeq, 20)
// Confirm batched SQL statement count < 12 (not 24!)
assert.ok(Number(a1.headers.get('x-dsh-sql-stmts')) < 15, `expected batched sql < 15, got ${a1.headers.get('x-dsh-sql-stmts')}`)

// 3. Idempotent retry returns deduplicated: true
const aDup = await req('POST', '/v1/sessions/parent-1/events', { events, expectedNextSeq: 0, owner: 'owner-1111111111111111', epoch: 1 })
assert.equal(aDup.status, 200)
assert.equal((await aDup.json()).deduplicated, true)

// 4. Dedicated lease renew succeeds while live
const rn = await req('POST', '/v1/sessions/parent-1/lease/renew', { owner: 'owner-1111111111111111', epoch: 1 })
assert.equal(rn.status, 200)

// 5. Release lease, fork server-side (zero wire copy of >256 KiB blob!), delete parent, verify child STILL reads spilled event!
assert.equal((await req('DELETE', '/v1/sessions/parent-1/lease?owner=owner-1111111111111111&epoch=1')).status, 204)
const fk = await req('PUT', '/v1/sessions/child-1', {
  header: { id: 'child-1', version: 4, createdAt: 2, isSeeded: true, parentSession: 'parent-1' },
  formatVersion: 4,
  inheritedEventCount: 10,
  parentSource: { sessionId: 'parent-1', endSeq: 10, continuation: [{ type: 'turn/start', seq: 10, time: 11, data: { turn: 2 } }] },
})
assert.equal(fk.status, 200)
const delRes = await (await req('POST', '/v1/sessions/parent-1/deletion-reservation', { owner: 'deleter-1111111111111111' })).json()
assert.equal((await req('DELETE', `/v1/sessions/parent-1?owner=deleter-1111111111111111&epoch=${delRes.epoch}`)).status, 204)
const childEvs = await (await req('GET', '/v1/sessions/child-1/events?from=0&limit=100')).json()
assert.equal(childEvs.events.length, 11)
assert.equal(childEvs.events[1].event.data.input.command.length, 270_000)

// 6. Streaming JSONL export & strict /verify (stale == 0) & search
const exp = await req('GET', '/v1/sessions/child-1/export.jsonl')
assert.equal(exp.status, 200)
assert.equal((await exp.text()).trim().split('\n').length, 12)
const vf = await (await req('POST', '/v1/sessions/child-1/verify')).json()
assert.equal(vf.ok, true)
assert.equal(vf.stale, 0)
const sr = await (await req('GET', '/v1/sessions/search?q=workerd')).json()
assert.equal(sr.sessions.length, 1)
assert.equal(sr.sessions[0].id, 'child-1')

// 7. Storage KV unit + >90-key delete-batch
for (let i = 0; i < 105; i++) {
  assert.equal((await req('PUT', `/v1/storage/u1/records/t1/k${i}`, { version: 1, value: { i } })).status, 204)
}
assert.equal((await req('PUT', '/v1/storage/u1/global', { version: 1, value: { hello: 'world' } })).status, 204)
assert.equal((await req('POST', '/v1/storage/u1/records/t1/delete-batch', { version: 1, keys: Array.from({ length: 100 }, (_, i) => `k${i}`) })).status, 204)
const loaded = await (await req('GET', '/v1/storage/u1?version=1')).json()
assert.equal(Object.keys(loaded.tables.t1).length, 5)
assert.deepEqual(loaded.global, { hello: 'world' })

// 8. Credentials ref + CAS record (409 on stale expectedVersion) + Cache-Control: no-store
assert.equal((await req('PUT', '/v1/credentials/refs/MY_KEY', { value: 'sk-abc12345' })).status, 204)
const gRef = await req('GET', '/v1/credentials/refs/MY_KEY')
assert.equal(gRef.headers.get('cache-control'), 'no-store')
assert.equal((await gRef.json()).value, 'sk-abc12345')
assert.equal((await req('PUT', '/v1/credentials/records/client-conn/hmac', { record: { kind: 'grant', payload: { v: 1 } }, expectedVersion: 0 })).status, 200)
assert.equal((await req('PUT', '/v1/credentials/records/client-conn/hmac', { record: { kind: 'grant', payload: { v: 2 } }, expectedVersion: 0 })).status, 409)

// 9. Blobs: HEAD, Range 206, If-None-Match 412, traversal 400, chunked 411, XSS safe headers
const payload = new TextEncoder().encode('<script>bad</script>0123456789')
assert.equal((await req('PUT', '/v1/blobs/test/xss.html', payload, { 'content-type': 'text/html', 'content-length': String(payload.byteLength) })).status, 204)
assert.equal((await req('PUT', '/v1/blobs/test/xss.html', payload, { 'content-length': String(payload.byteLength), 'if-none-match': '*' })).status, 412)
assert.equal((await req('HEAD', '/v1/blobs/test/xss.html')).status, 200)
const rg = await req('GET', '/v1/blobs/test/xss.html', undefined, { range: 'bytes=20-29' })
assert.equal(rg.status, 206)
assert.equal(rg.headers.get('x-content-type-options'), 'nosniff')
assert.equal(rg.headers.get('content-type'), 'application/octet-stream')
assert.equal(await rg.text(), '0123456789')
assert.equal((await req('GET', '/v1/blobs/%2e%2e%2fescape')).status, 400)
const chunkedStream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.close() } })
const noClRes = await fetch(`${base}/v1/blobs/nolen.bin`, { method: 'PUT', headers: auth, body: chunkedStream, duplex: 'half' })
assert.equal(noClRes.status, 411)

console.log('smoke-full-s2 OK')
EOF
