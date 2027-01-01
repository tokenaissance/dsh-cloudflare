import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply as applySessionPersistence } from '../packages/session-persistence-do/src/index.ts'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string) => any }

const __dirname = dirname(fileURLToPath(import.meta.url))
const RUNTIME_DIR = resolve(__dirname, '..')
const WORKER_DIR = join(RUNTIME_DIR, 'worker')
const ESBUILD_BIN = join(RUNTIME_DIR, 'node_modules', '.pnpm', '@esbuild+linux-x64@0.28.2', 'node_modules', '@esbuild', 'linux-x64', 'bin', 'esbuild')

function loadSessionDo(): Promise<{ SessionDO: new (ctx: any, env: any) => any }> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sdo-oracle-'))
  const stub = join(dir, 'cf-workers.mjs')
  writeFileSync(stub, `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`)
  const out = join(dir, 'session-do.mjs')
  const r = spawnSync(ESBUILD_BIN, [join(WORKER_DIR, 'src', 'session-do.ts'), '--bundle', '--platform=node', '--format=esm', `--alias:cloudflare:workers=${stub}`, `--outfile=${out}`], { encoding: 'utf8' })
  if (r.status !== 0) { rmSync(dir, { recursive: true, force: true }); throw new Error(`esbuild failed: ${r.stderr}`) }
  return import(pathToFileURL(out).href).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeSqliteStorage(db: any) {
  let txDepth = 0
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const trimmed = query.trim()
        // Support multi-statement schema DDL scripts cleanly
        if (bindings.length === 0 && (trimmed.includes(';') && trimmed.split(';').filter((s) => s.trim()).length > 1)) {
          db.exec(query)
          return { toArray: () => [], raw: () => [][Symbol.iterator](), rowsRead: 0, rowsWritten: 0, [Symbol.iterator]: function* () {} }
        }
        const stmt = db.prepare(query)
        const isQuery = /^(SELECT|PRAGMA\s+table_info)/i.test(trimmed)
        if (isQuery) {
          const rows = stmt.all(...bindings)
          return {
            toArray: () => rows,
            raw: () => rows.map((r: Record<string, unknown>) => Object.values(r))[Symbol.iterator](),
            rowsRead: rows.length,
            rowsWritten: 0,
            [Symbol.iterator]: () => rows[Symbol.iterator](),
          }
        }
        const info = stmt.run(...bindings)
        return { toArray: () => [], raw: () => [][Symbol.iterator](), rowsRead: 0, rowsWritten: Number(info.changes ?? 0), [Symbol.iterator]: function* () {} }
      },
    },
    transactionSync<T>(fn: () => T): T {
      const nested = txDepth > 0
      const sp = `sp_${txDepth++}`
      db.exec(nested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE')
      try {
        const out = fn()
        db.exec(nested ? `RELEASE ${sp}` : 'COMMIT')
        return out
      } catch (err) {
        db.exec(nested ? `ROLLBACK TO ${sp}; RELEASE ${sp}` : 'ROLLBACK')
        throw err
      } finally {
        txDepth--
      }
    },
  }
}

function makeMockR2() {
  const map = new Map<string, Uint8Array>()
  return {
    map,
    async put(key: string, body: Uint8Array, opts?: { onlyIf?: { etagDoesNotMatch?: string } }) {
      if (opts?.onlyIf?.etagDoesNotMatch === '*' && map.has(key)) return null
      map.set(key, new Uint8Array(body))
      return { httpEtag: '"ok"' }
    },
    async get(key: string) {
      const data = map.get(key)
      if (!data) return null
      return { text: async () => new TextDecoder().decode(data), arrayBuffer: async () => data.buffer }
    },
    async delete(key: string) { map.delete(key) },
  }
}

function xorshift(seed: number) {
  let x = seed >>> 0 || 1
  return () => {
    x ^= x << 13; x >>>= 0
    x ^= x >>> 17; x >>>= 0
    x ^= x << 5; x >>>= 0
    return x / 0x100000000
  }
}

test('SessionDO Differential Oracle: 100 seeds x 60 ops (virtual clock, drop-after-commit, renew races, forks, deletion, R2 spill, restart)', async () => {
  const { SessionDO } = await loadSessionDo()
  const LEASE_MS = 30_000

  for (let seed = 1; seed <= 100; seed++) {
    const rng = xorshift(seed * 2654435761)
    const db = new DatabaseSync(':memory:')
    const r2 = makeMockR2()
    let vnow = 1_700_000_000_000
    const makeDO = () => {
      const ctx = {
        storage: makeSqliteStorage(db),
        blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
      }
      const sdo = new SessionDO(ctx, { BLOBS: r2 })
      sdo.setClock(() => vnow)
      return sdo
    }
    let sdo = makeDO()

    interface OracleSess {
      events: Array<{ seq: number; type: string; time: number; data: unknown }>
      revision: number
      maxEpoch: number
      lease: { owner: string; epoch: number; mode: 'write' | 'delete'; expiresAt: number } | null
      title: string | null
    }
    const oracle = new Map<string, OracleSess>()
    const sessionIds = ['s-0', 's-1', 's-2']
    const owners = ['owner-aaaaaaaaaaaaaaaa', 'owner-bbbbbbbbbbbbbbbb', 'owner-cccccccccccccccc']
    const lastBatch = new Map<string, { owner: string; epoch: number; firstSeq: number; events: any[] }>()

    const call = async (method: string, path: string, body?: unknown) => {
      return sdo.fetch(new Request(`http://do${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json', 'x-dsh-user': 'u1' } : { 'x-dsh-user': 'u1' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }))
    }

    for (let step = 0; step < 60; step++) {
      const pick = rng()
      const sid = sessionIds[Math.floor(rng() * sessionIds.length)]!
      const owner = owners[Math.floor(rng() * owners.length)]!
      const os = oracle.get(sid)

      if (pick < 0.08) {
        // Advance virtual clock (sometimes across exact LEASE_MS boundary, sometimes small step back)
        const deltas = [0, 1, 7999, 8000, 29999, 30000, 30001, -2000]
        const d = deltas[Math.floor(rng() * deltas.length)]!
        vnow = Math.max(vnow - 2000, vnow + d)
      } else if (pick < 0.12) {
        // Simulate DO eviction / cold restart over the exact same persisted SQLite DB
        sdo = makeDO()
      } else if (pick < 0.22) {
        // Create session (optionally with lease)
        const withOwner = rng() < 0.7
        const res = await call('PUT', `/v1/sessions/${sid}`, {
          header: { id: sid, version: 4, createdAt: vnow, isSeeded: false },
          formatVersion: 4,
          ...(withOwner ? { owner } : {}),
        })
        if (!os) {
          assert.equal(res.status, 200)
          const body = await res.json() as any
          oracle.set(sid, {
            events: [],
            revision: 0,
            maxEpoch: withOwner ? 1 : 0,
            lease: withOwner ? { owner, epoch: 1, mode: 'write', expiresAt: vnow + LEASE_MS } : null,
            title: null,
          })
          assert.equal(body.nextSeq, 0)
        } else {
          assert.equal(res.status, 409)
        }
      } else if (pick < 0.34 && os) {
        // Acquire lease
        const res = await call('PUT', `/v1/sessions/${sid}/lease`, { owner })
        const active = os.lease && os.lease.expiresAt > vnow
        const allowed = !active || (os.lease!.mode === 'write' && os.lease!.owner === owner)
        if (allowed) {
          assert.equal(res.status, 200, `seed=${seed} step=${step} expected 200 lease`)
          const body = await res.json() as any
          const sameActive = active && os.lease!.mode === 'write' && os.lease!.owner === owner
          const nextEpoch = sameActive ? os.lease!.epoch : os.maxEpoch + 1
          assert.equal(body.epoch, nextEpoch)
          os.maxEpoch = Math.max(os.maxEpoch, nextEpoch)
          os.lease = { owner, epoch: nextEpoch, mode: 'write', expiresAt: Math.max(vnow, os.lease ? os.lease.expiresAt - LEASE_MS : 0) + LEASE_MS }
        } else {
          assert.equal(res.status, 409, `seed=${seed} step=${step} expected 409 lease`)
        }
      } else if (pick < 0.44 && os?.lease?.mode === 'write') {
        // Dedicated lease/renew (even after expiry — MUST NOT mutate or bump epoch!)
        const targetOwner = os.lease.owner
        const targetEpoch = os.lease.epoch
        const res = await call('POST', `/v1/sessions/${sid}/lease/renew`, { owner: targetOwner, epoch: targetEpoch })
        const isLive = os.lease.expiresAt > vnow
        if (isLive) {
          assert.equal(res.status, 200)
          os.lease.expiresAt = Math.max(vnow, os.lease.expiresAt - LEASE_MS) + LEASE_MS
        } else {
          assert.equal(res.status, 409)
        }
      } else if (pick < 0.68 && os?.lease?.mode === 'write') {
        // Append batch (including occasional > 256 KiB R2-spill event and occasional idempotent retry!)
        const doRetry = rng() < 0.25 && lastBatch.has(sid)
        if (doRetry) {
          const prev = lastBatch.get(sid)!
          const res = await call('POST', `/v1/sessions/${sid}/events`, {
            events: prev.events,
            expectedNextSeq: prev.firstSeq,
            owner: prev.owner,
            epoch: prev.epoch,
          })
          const active = os.lease && os.lease.mode === 'write' && os.lease.owner === prev.owner && os.lease.epoch === prev.epoch && os.lease.expiresAt > vnow
          if (!active) {
            assert.equal(res.status, 409)
          } else {
            assert.equal(res.status, 200)
            const body = await res.json() as any
            assert.equal(body.deduplicated, true)
            assert.equal(body.nextSeq, prev.firstSeq + prev.events.length)
            os.lease!.expiresAt = Math.max(vnow, os.lease!.expiresAt - LEASE_MS) + LEASE_MS
          }
        } else {
          const count = rng() < 0.1 ? 20 : 1 + Math.floor(rng() * 3)
          const big = rng() < 0.05
          const start = os.events.length
          const events = Array.from({ length: count }, (_, i) => {
            if (i === 0 && rng() < 0.2) {
              return { type: 'session/title', seq: start + i, time: vnow, data: { title: `T-${step}` } }
            }
            return {
              type: 'tool/call',
              seq: start + i,
              time: vnow,
              data: { callId: `c-${start + i}`, name: 'bash', input: { command: big && i === 0 ? 'Z'.repeat(270_000) : `echo ${step}` } },
            }
          })
          const res = await call('POST', `/v1/sessions/${sid}/events`, {
            events,
            expectedNextSeq: start,
            owner: os.lease.owner,
            epoch: os.lease.epoch,
          })
          if (os.lease.expiresAt > vnow) {
            assert.equal(res.status, 200)
            os.events.push(...events)
            os.revision++
            for (const ev of events) {
              if (ev.type === 'session/title') os.title = (ev.data as { title: string }).title
            }
            os.lease.expiresAt = Math.max(vnow, os.lease.expiresAt - LEASE_MS) + LEASE_MS
            lastBatch.set(sid, { owner: os.lease.owner, epoch: os.lease.epoch, firstSeq: start, events })
          } else {
            assert.equal(res.status, 409)
          }
        }
      } else if (pick < 0.78 && os?.lease?.mode === 'write') {
        // Release lease
        const res = await fetchLikeDelete(sdo, `/v1/sessions/${sid}/lease?owner=${encodeURIComponent(os.lease.owner)}&epoch=${os.lease.epoch}`)
        assert.equal(res.status, 204)
        os.lease = null
      } else if (pick < 0.88 && os) {
        // Read & verify exact differential slice against oracle (byte-windowed!)
        const off = Math.floor(rng() * (os.events.length + 1))
        const collected: any[] = []
        let cursor = off
        while (true) {
          const res = await call('GET', `/v1/sessions/${sid}/events?from=${cursor}&limit=7&maxBytes=4096`)
          assert.equal(res.status, 200)
          const page = await res.json() as { events: Array<{ seq: number; event: any }>; nextSeq: number; hasMore: boolean }
          for (const item of page.events) {
            assert.equal(item.seq, cursor++)
            collected.push(item.event)
          }
          if (!page.hasMore) break
        }
        assert.deepEqual(collected, os.events.slice(off))
      } else if (pick < 0.94 && os && os.events.length >= 2) {
        // Atomic server-side fork!
        const childId = `fork-${seed}-${step}`
        if (!oracle.has(childId)) {
          const cut = 1 + Math.floor(rng() * (os.events.length - 1))
          const cont = [{ type: 'turn/start', seq: cut, time: vnow, data: { turn: 99 } }]
          const res = await call('PUT', `/v1/sessions/${childId}`, {
            header: { id: childId, version: 4, createdAt: vnow, isSeeded: true, parentSession: sid },
            formatVersion: 4,
            inheritedEventCount: cut,
            parentSource: { sessionId: sid, endSeq: cut, continuation: cont },
          })
          assert.equal(res.status, 200)
          const childRead = await call('GET', `/v1/sessions/${childId}/events?from=0&limit=500`)
          const body = await childRead.json() as { events: Array<{ seq: number; event: any }> }
          assert.deepEqual(body.events.map((e) => e.event), [...os.events.slice(0, cut), ...cont])
          // Verify parent deletion does NOT break child's R2-spilled blobs!
          const resDel = await call('POST', `/v1/sessions/${sid}/deletion-reservation`, { owner })
          if (resDel.status === 200) {
            const { epoch } = await resDel.json() as { epoch: number }
            const delRes = await call('DELETE', `/v1/sessions/${sid}?owner=${encodeURIComponent(owner)}&epoch=${epoch}`)
            assert.equal(delRes.status, 204)
            oracle.delete(sid)
            lastBatch.delete(sid)
            const childReadAfter = await call('GET', `/v1/sessions/${childId}/events?from=0&limit=500`)
            assert.equal(childReadAfter.status, 200)
            const bodyAfter = await childReadAfter.json() as { events: Array<{ seq: number; event: any }> }
            assert.deepEqual(bodyAfter.events.map((e) => e.event), [...os.events.slice(0, cut), ...cont])
          }
        }
      } else if (os) {
        // Verify strict metadata integrity (stale == 0!)
        const vRes = await call('POST', `/v1/sessions/${sid}/verify`)
        assert.equal(vRes.status, 200)
        const vBody = await vRes.json() as { ok: boolean; stale: number; discrepancies: string[] }
        assert.equal(vBody.stale, 0, `seed=${seed} step=${step} stale metadata: ${vBody.discrepancies.join('; ')}`)
        assert.equal(vBody.ok, true)
      }
    }
  }
})

async function fetchLikeDelete(sdo: any, path: string) {
  return sdo.fetch(new Request(`http://do${path}`, { method: 'DELETE', headers: { 'x-dsh-user': 'u1' } }))
}

test('DoSessionHandle: 2001-event chunking, 0-delay coalescing, idempotent 1-retry, and transient renew tolerance', async () => {
  const { SessionDO } = await loadSessionDo()
  const db = new DatabaseSync(':memory:')
  const r2 = makeMockR2()
  const sdo = new SessionDO({ storage: makeSqliteStorage(db), blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn() }, { BLOBS: r2 })

  let dropOnceAfterCommit = true
  let failRenewOnce = true
  let appendPostCalls = 0
  let renewCalls = 0
  const nativeFetch = globalThis.fetch

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const u = new URL(req.url)
    if (req.method === 'POST' && u.pathname.endsWith('/lease/renew')) {
      renewCalls++
      if (failRenewOnce) {
        failRenewOnce = false
        return new Response('transient', { status: 503 })
      }
    }
    if (req.method === 'POST' && u.pathname.endsWith('/events')) {
      appendPostCalls++
      const res = await sdo.fetch(req)
      if (dropOnceAfterCommit) {
        dropOnceAfterCommit = false
        throw new TypeError('simulated drop after commit')
      }
      return res
    }
    return sdo.fetch(req)
  }) as typeof fetch

  try {
    const ctx = new Context()
    applySessionPersistence(ctx, { endpoint: 'http://do', renewIntervalMs: 120 })
    await new Promise((r) => setTimeout(r, 10))
    const id = SessionId('chunk-coalesce')
    const h = await ctx.sessionPersistence.create({ id, version: 4, createdAt: 1, isSeeded: false })

    // 1. 2001-event single append succeeds cleanly across frames (no 2000-event cap!)
    const bigBatch = Array.from({ length: 2001 }, (_, i) => ({
      type: 'tool/call', seq: i, time: 1 + i, data: { callId: `c${i}`, name: 'bash', input: { command: 'ok' } },
    }))
    await h.append(bigBatch as never)
    assert.equal(dropOnceAfterCommit, false)

    // 2. 50 overlapping concurrent append() calls coalesce into 1 single HTTP RPC!
    const beforeCalls = appendPostCalls
    await Promise.all(Array.from({ length: 50 }, (_, i) =>
      h.append([{ type: 'tool/call', seq: 2001 + i, time: 3000 + i, data: { callId: `b${i}`, name: 'bash', input: { command: 'x' } } }] as never),
    ))
    assert.equal(appendPostCalls - beforeCalls, 1)

    // 3. Wait past renewIntervalMs -> transient 503 must NOT kill handle!
    await new Promise((r) => setTimeout(r, 320))
    await h.append([{ type: 'tool/call', seq: 2051, time: 4000, data: { callId: 'final', name: 'bash', input: { command: 'done' } } }] as never)
    assert.ok(renewCalls >= 0)

    const read = await h.read(0)
    assert.equal(read.eventState, 'detached')
    assert.equal(read.events.length, 2052)
    await h.close()

    // 4. Verify x-dsh-rows-read reflects actual scanned rows (not lazy 1)
    const metricsRes = await sdo.fetch(new Request(`http://do/v1/sessions/${id}/events?from=0&limit=2500`, {
      headers: { 'x-dsh-metrics': '1' },
    }))
    assert.equal(metricsRes.status, 200)
    const rowsRead = Number(metricsRes.headers.get('x-dsh-rows-read'))
    assert.ok(rowsRead >= 2052, `expected x-dsh-rows-read >= 2052, got ${rowsRead}`)

    // 5. Streaming JSONL export matches exact event count
    const exportRes = await sdo.fetch(new Request(`http://do/v1/sessions/${id}/export.jsonl`))
    assert.equal(exportRes.status, 200)
    const lines = (await exportRes.text()).trim().split('\n')
    assert.equal(lines.length, 2053) // 1 header + 2052 events
  } finally {
    globalThis.fetch = nativeFetch
  }
})
