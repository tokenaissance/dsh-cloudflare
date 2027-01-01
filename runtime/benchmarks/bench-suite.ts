/**
 * Frozen 6-axis cold benchmark suite for dsh-cloudflare/runtime.
 *
 * Usage:
 *   node --experimental-transform-types benchmarks/bench-suite.ts --arm baseline --out benchmarks/results/baseline.json
 *
 * Runs identically against the untouched baseline (cf3dbcb) and optimized builds.
 * Measures all 6 axes: wall time, CPU time, peak & retained RSS (+ heap),
 * stored logical/allocated bytes + network bytes, cache size/lifetime, and
 * threads/RPCs/SQL/crypto counters. Never resamples or hides FAIL/NOT_RUN rows.
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply as applySessionPersistence } from '../packages/session-persistence-do/src/index.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const RUNTIME_DIR = resolve(__dirname, '..')
const WORKER_DIR = join(RUNTIME_DIR, 'worker')
const CONTAINER_DIR = join(WORKER_DIR, 'containers', 'dsh')
const ESBUILD_BIN = join(RUNTIME_DIR, 'node_modules', '.pnpm', '@esbuild+linux-x64@0.28.2', 'node_modules', '@esbuild', 'linux-x64', 'bin', 'esbuild')
const WRANGLER_BIN = join(WORKER_DIR, 'node_modules', '.bin', 'wrangler')

interface Args {
  arm: string
  out: string
  port: number
}

function parseArgs(argv: string[]): Args {
  let arm = 'unknown'
  let out = ''
  let port = 18787
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--arm' && argv[i + 1]) arm = argv[++i]!
    else if (argv[i] === '--out' && argv[i + 1]) out = argv[++i]!
    else if (argv[i] === '--port' && argv[i + 1]) port = Number(argv[++i]!)
  }
  if (!out) out = join(__dirname, 'results', `${arm}.json`)
  return { arm, out, port }
}

interface ProcMem {
  vmRssBytes: number | null
  vmHwmBytes: number | null
  threads: number | null
}

function readProcStatus(pid: number): ProcMem {
  try {
    const text = readFileSync(`/proc/${pid}/status`, 'utf8')
    const rss = /^VmRSS:\s+(\d+)\s+kB$/m.exec(text)
    const hwm = /^VmHWM:\s+(\d+)\s+kB$/m.exec(text)
    const thr = /^Threads:\s+(\d+)$/m.exec(text)
    return {
      vmRssBytes: rss ? Number(rss[1]) * 1024 : null,
      vmHwmBytes: hwm ? Number(hwm[1]) * 1024 : null,
      threads: thr ? Number(thr[1]) : null,
    }
  } catch {
    return { vmRssBytes: null, vmHwmBytes: null, threads: null }
  }
}

function readProcCpuMs(pid: number): number | null {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const end = text.lastIndexOf(')')
    if (end < 0) return null
    const fields = text.slice(end + 2).split(' ')
    const utime = Number(fields[11] ?? '0')
    const stime = Number(fields[12] ?? '0')
    return ((utime + stime) / 100) * 1000
  } catch {
    return null
  }
}

function dirSizes(root: string): { logicalBytes: number; allocatedBytes: number; files: number } {
  let logicalBytes = 0
  let allocatedBytes = 0
  let files = 0
  if (!existsSync(root)) return { logicalBytes: 0, allocatedBytes: 0, files: 0 }
  const stack = [root]
  while (stack.length > 0) {
    const cur = stack.pop()!
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) {
        const st = statSync(full)
        logicalBytes += st.size
        allocatedBytes += (st.blocks ?? Math.ceil(st.size / 512)) * 512
        files++
      }
    }
  }
  return { logicalBytes, allocatedBytes, files }
}

function findChildPids(ppid: number): number[] {
  const result: number[] = []
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue
      const pid = Number(name)
      if (pid === ppid) continue
      try {
        const status = readFileSync(`/proc/${pid}/status`, 'utf8')
        const m = /^PPid:\s+(\d+)$/m.exec(status)
        if (m && Number(m[1]) === ppid) {
          result.push(pid, ...findChildPids(pid))
        }
      } catch { /* exited */ }
    }
  } catch { /* ignore */ }
  return result
}

function aggregateProcStats(rootPid: number): { rssBytes: number; hwmBytes: number; threads: number; cpuMs: number; procCount: number } {
  const pids = [rootPid, ...findChildPids(rootPid)]
  let rssBytes = 0
  let hwmBytes = 0
  let threads = 0
  let cpuMs = 0
  let procCount = 0
  for (const pid of pids) {
    const mem = readProcStatus(pid)
    if (mem.vmRssBytes !== null) {
      rssBytes += mem.vmRssBytes
      hwmBytes += mem.vmHwmBytes ?? mem.vmRssBytes
      threads += mem.threads ?? 0
      cpuMs += readProcCpuMs(pid) ?? 0
      procCount++
    }
  }
  return { rssBytes, hwmBytes, threads, cpuMs, procCount }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p))
  return Number(sorted[idx]!.toFixed(3))
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

interface HttpCounters {
  rpcs: number
  bytesSent: number
  bytesReceived: number
  sqlStmts: number | null
  rowsRead: number | null
  rowsWritten: number | null
  doJsonParses: number | null
  latenciesMs: number[]
}

function makeHttpCounters(): HttpCounters {
  return { rpcs: 0, bytesSent: 0, bytesReceived: 0, sqlStmts: null, rowsRead: null, rowsWritten: null, doJsonParses: null, latenciesMs: [] }
}

interface BenchRow {
  id: string
  category: string
  label: string
  status: 'PASS' | 'FAIL' | 'NOT_RUN'
  reason?: string
  rttMs: number
  size: number | string
  wallMs: number
  p50Ms?: number
  p95Ms?: number
  clientCpuMs: number
  serverCpuMs: number | null
  clientPeakRssBytes: number | null
  clientRetainedRssBytes: number | null
  clientHeapUsedBytes: number
  serverPeakRssBytes: number | null
  serverRetainedRssBytes: number | null
  storedLogicalBytes: number | null
  storedAllocatedBytes: number | null
  bytesSent: number
  bytesReceived: number
  cache: string
  clientThreads: number | null
  serverThreads: number | null
  rpcs: number
  counters: Record<string, number | string | null>
  outputDigest: string | null
}

async function startFreshWrangler(port: number): Promise<{ base: string; stateDir: string; proc: ChildProcess; stop: () => Promise<void> }> {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-bench-state-'))
  const logFile = join(stateDir, 'wrangler.log')
  const configDir = '/tmp/.config'
  mkdirSync(configDir, { recursive: true })
  const proc = spawn(WRANGLER_BIN, ['dev', '--config', 'wrangler.smoke.toml', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', stateDir], {
    cwd: WORKER_DIR,
    env: { ...process.env, XDG_CONFIG_HOME: configDir, WRANGLER_SEND_METRICS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logBuf = ''
  proc.stdout?.on('data', (c) => { logBuf += c.toString(); writeFileSync(logFile, logBuf) })
  proc.stderr?.on('data', (c) => { logBuf += c.toString(); writeFileSync(logFile, logBuf) })
  const base = `http://127.0.0.1:${port}`
  let ready = false
  for (let i = 0; i < 120; i++) {
    if (proc.exitCode !== null) break
    try {
      const res = await fetch(`${base}/`, {
        headers: { 'cf-access-authenticated-user-email': 'dev@example.com', 'x-dev-user': 'dev@example.com' },
        signal: AbortSignal.timeout(1000),
      })
      await res.body?.cancel()
      if (res.status === 200) { ready = true; break }
    } catch { /* wait */ }
    await delay(250)
  }
  if (!ready) {
    proc.kill('SIGKILL')
    throw new Error(`wrangler dev failed to start:\n${logBuf.slice(-2000)}`)
  }
  const stop = async () => {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM')
      await Promise.race([new Promise((r) => proc.once('exit', r)), delay(5000)])
      if (proc.exitCode === null) proc.kill('SIGKILL')
    }
    rmSync(stateDir, { recursive: true, force: true })
  }
  return { base, stateDir, proc, stop }
}

function makeInstrumentedFetch(nativeFetch: typeof fetch, counters: HttpCounters, rttMs: number): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const start = performance.now()
    if (rttMs > 0) await delay(rttMs)
    const headers = new Headers(init?.headers)
    headers.set('cf-access-authenticated-user-email', 'dev@example.com')
    headers.set('x-dev-user', 'dev@example.com')
    headers.set('x-dsh-metrics', '1')
    let sent = 0
    if (typeof init?.body === 'string') sent = Buffer.byteLength(init.body)
    else if (init?.body instanceof Uint8Array) sent = init.body.byteLength
    else if (init?.body instanceof ArrayBuffer) sent = init.body.byteLength
    counters.rpcs++
    counters.bytesSent += sent
    const res = await nativeFetch(input, { ...init, headers })
    const buf = await res.clone().arrayBuffer()
    counters.bytesReceived += buf.byteLength
    const hSql = res.headers.get('x-dsh-sql-stmts')
    if (hSql !== null) counters.sqlStmts = (counters.sqlStmts ?? 0) + Number(hSql)
    const hRr = res.headers.get('x-dsh-rows-read')
    if (hRr !== null) counters.rowsRead = (counters.rowsRead ?? 0) + Number(hRr)
    const hRw = res.headers.get('x-dsh-rows-written')
    if (hRw !== null) counters.rowsWritten = (counters.rowsWritten ?? 0) + Number(hRw)
    const hJp = res.headers.get('x-dsh-json-parses')
    if (hJp !== null) counters.doJsonParses = (counters.doJsonParses ?? 0) + Number(hJp)
    counters.latenciesMs.push(performance.now() - start)
    return res
  }) as typeof fetch
}

function makeEvents(startSeq: number, count: number, payloadBytes = 128) {
  const filler = 'x'.repeat(payloadBytes)
  const out = []
  for (let i = 0; i < count; i++) {
    out.push({ type: 'tool/call', seq: startSeq + i, time: 1700000000000 + startSeq + i, data: { callId: `c-${startSeq + i}`, name: 'bash', input: { command: filler } } })
  }
  return out
}

async function runWithSessionProvider(base: string, rttMs: number, fn: (ctx: Context, counters: HttpCounters) => Promise<void>): Promise<HttpCounters> {
  const nativeFetch = globalThis.fetch
  const counters = makeHttpCounters()
  globalThis.fetch = makeInstrumentedFetch(nativeFetch, counters, rttMs)
  const ctx = new Context()
  try {
    applySessionPersistence(ctx, { endpoint: base })
    await delay(10)
    await fn(ctx, counters)
    return counters
  } finally {
    globalThis.fetch = nativeFetch
  }
}

async function measureRow(
  meta: Pick<BenchRow, 'id' | 'category' | 'label' | 'rttMs' | 'size' | 'cache'>,
  serverPid: number | null,
  stateDir: string | null,
  fn: () => Promise<{ counters: HttpCounters; extra?: Record<string, number | string | null>; outputDigest?: string | null; status?: 'PASS' | 'FAIL' | 'NOT_RUN'; reason?: string }>,
): Promise<BenchRow> {
  const clientCpuStart = process.cpuUsage()
  const serverBefore = serverPid ? aggregateProcStats(serverPid) : null
  const t0 = performance.now()
  let res: Awaited<ReturnType<typeof fn>>
  let caughtErr: string | undefined
  try {
    res = await fn()
  } catch (err) {
    caughtErr = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    res = { counters: makeHttpCounters(), status: 'FAIL', reason: caughtErr }
  }
  const wallMs = Number((performance.now() - t0).toFixed(3))
  const clientCpu = process.cpuUsage(clientCpuStart)
  const clientMem = readProcStatus(process.pid)
  const serverAfter = serverPid ? aggregateProcStats(serverPid) : null
  const storage = stateDir ? dirSizes(stateDir) : null
  return {
    ...meta,
    status: res.status ?? 'PASS',
    ...(res.reason ? { reason: res.reason } : {}),
    wallMs,
    p50Ms: percentile(res.counters.latenciesMs, 0.5),
    p95Ms: percentile(res.counters.latenciesMs, 0.95),
    clientCpuMs: Number(((clientCpu.user + clientCpu.system) / 1000).toFixed(3)),
    serverCpuMs: serverBefore && serverAfter ? Number(Math.max(0, serverAfter.cpuMs - serverBefore.cpuMs).toFixed(3)) : null,
    clientPeakRssBytes: clientMem.vmHwmBytes,
    clientRetainedRssBytes: clientMem.vmRssBytes,
    clientHeapUsedBytes: process.memoryUsage().heapUsed,
    serverPeakRssBytes: serverAfter?.hwmBytes ?? null,
    serverRetainedRssBytes: serverAfter?.rssBytes ?? null,
    storedLogicalBytes: storage?.logicalBytes ?? null,
    storedAllocatedBytes: storage?.allocatedBytes ?? null,
    bytesSent: res.counters.bytesSent,
    bytesReceived: res.counters.bytesReceived,
    clientThreads: clientMem.threads,
    serverThreads: serverAfter?.threads ?? null,
    rpcs: res.counters.rpcs,
    counters: {
      sqlStmts: res.counters.sqlStmts,
      rowsRead: res.counters.rowsRead,
      rowsWritten: res.counters.rowsWritten,
      doJsonParses: res.counters.doJsonParses,
      ...(res.extra ?? {}),
    },
    outputDigest: res.outputDigest ?? null,
  }
}

async function benchSessionSuite(port: number, rows: BenchRow[]) {
  // B1: Lifecycle (create + open('write') + close) — 10 vs 100 at +0 ms and +10 ms RTT
  for (const rttMs of [0, 10]) {
    for (const n of [10, 100]) {
      const w = await startFreshWrangler(port)
      try {
        rows.push(await measureRow(
          { id: `B1-lifecycle-${n}-rtt${rttMs}`, category: 'session-lifecycle', label: `create+open(write)+close x${n}`, rttMs, size: n, cache: 'cold fresh workerd + empty DO SQLite' },
          w.proc.pid ?? null,
          w.stateDir,
          async () => {
            const ids: string[] = []
            const counters = await runWithSessionProvider(w.base, rttMs, async (ctx) => {
              for (let i = 0; i < n; i++) {
                const id = SessionId(`life-${i}`)
                ids.push(id)
                const h1 = await ctx.sessionPersistence.create({ id, version: 4, createdAt: i + 1, isSeeded: false })
                await h1.close()
                const h2 = await ctx.sessionPersistence.open(id, 'write')
                await h2.close()
              }
            })
            return { counters, outputDigest: sha256Hex(ids.join(',')) }
          },
        ))
      } finally { await w.stop() }
    }
  }

  // B2a: Batch append — 200 vs 2,000 events at +0 ms and +10 ms RTT
  for (const rttMs of [0, 10]) {
    for (const n of [200, 2000]) {
      const w = await startFreshWrangler(port)
      try {
        rows.push(await measureRow(
          { id: `B2a-batch-append-${n}-rtt${rttMs}`, category: 'session-append', label: `batch append ${n} events`, rttMs, size: n, cache: 'cold fresh workerd + empty DO SQLite' },
          w.proc.pid ?? null,
          w.stateDir,
          async () => {
            const batch = makeEvents(0, n, 128)
            const counters = await runWithSessionProvider(w.base, rttMs, async (ctx) => {
              const id = SessionId(`batch-${n}`)
              const h = await ctx.sessionPersistence.create({ id, version: 4, createdAt: 1, isSeeded: false })
              await h.append(batch as never)
              await h.flush()
              await h.close()
            })
            return { counters, outputDigest: sha256Hex(JSON.stringify(batch)) }
          },
        ))
      } finally { await w.stop() }
    }
  }

  // B2b: Bound+1 append — 2,001 events (artificial cap check!)
  {
    const w = await startFreshWrangler(port)
    try {
      rows.push(await measureRow(
        { id: 'B2b-append-bound-plus-1-2001', category: 'session-append', label: 'single append 2001 events (bound+1)', rttMs: 0, size: 2001, cache: 'cold fresh workerd + empty DO SQLite' },
        w.proc.pid ?? null,
        w.stateDir,
        async () => {
          const batch = makeEvents(0, 2001, 64)
          const counters = await runWithSessionProvider(w.base, 0, async (ctx) => {
            const id = SessionId('batch-2001')
            const h = await ctx.sessionPersistence.create({ id, version: 4, createdAt: 1, isSeeded: false })
            await h.append(batch as never)
            await h.close()
          })
          return { counters, outputDigest: sha256Hex(JSON.stringify(batch)) }
        },
      ))
    } finally { await w.stop() }
  }

  // B2c: Concurrent burst append — 10 vs 100 overlapping append() calls at +10 ms RTT
  for (const m of [10, 100]) {
    const w = await startFreshWrangler(port)
    try {
      rows.push(await measureRow(
        { id: `B2c-burst-append-${m}-rtt10`, category: 'session-append', label: `${m} overlapping append() calls`, rttMs: 10, size: m, cache: 'cold fresh workerd + empty DO SQLite' },
        w.proc.pid ?? null,
        w.stateDir,
        async () => {
          const events = makeEvents(0, m, 128)
          const counters = await runWithSessionProvider(w.base, 10, async (ctx) => {
            const id = SessionId(`burst-${m}`)
            const h = await ctx.sessionPersistence.create({ id, version: 4, createdAt: 1, isSeeded: false })
            await Promise.all(events.map((ev) => h.append([ev] as never)))
            await h.close()
          })
          return { counters, outputDigest: sha256Hex(JSON.stringify(events)) }
        },
      ))
    } finally { await w.stop() }
  }

  // B3a: Session read — seed N small events, restart cold workerd, read(0)
  for (const rttMs of [0, 10]) {
    for (const n of [200, 2000, 10000]) {
      const w = await startFreshWrangler(port)
      try {
        const id = SessionId(`read-${n}`)
        // Untimed fixture seed
        await runWithSessionProvider(w.base, 0, async (ctx) => {
          const h = await ctx.sessionPersistence.create({ id, version: 4, createdAt: 1, isSeeded: false })
          for (let off = 0; off < n; off += 1000) {
            const cnt = Math.min(1000, n - off)
            await h.append(makeEvents(off, cnt, 128) as never)
          }
          await h.close()
        })
        rows.push(await measureRow(
          { id: `B3a-read-${n}-rtt${rttMs}`, category: 'session-read', label: `read(0) ${n} small events`, rttMs, size: n, cache: 'seeded SQLite, fresh client handle (DO warm from seed)' },
          w.proc.pid ?? null,
          w.stateDir,
          async () => {
            let digest = ''
            let count = 0
            const counters = await runWithSessionProvider(w.base, rttMs, async (ctx) => {
              const h = await ctx.sessionPersistence.open(id, 'read')
              const res = await h.read(0)
              count = res.events.length
              digest = sha256Hex(JSON.stringify(res.events))
              await h.close()
            })
            return { counters, extra: { readEvents: count }, outputDigest: digest }
          },
        ))
      } finally { await w.stop() }
    }
  }

  // B3b: Large events read (500 x 20 KiB = ~10 MiB total)
  {
    const w = await startFreshWrangler(port)
    try {
      const id = SessionId('read-large-500')
      await runWithSessionProvider(w.base, 0, async (ctx) => {
        const h = await ctx.sessionPersistence.create({ id, version: 4, createdAt: 1, isSeeded: false })
        for (let off = 0; off < 500; off += 50) {
          await h.append(makeEvents(off, 50, 20_000) as never)
        }
        await h.close()
      })
      rows.push(await measureRow(
        { id: 'B3b-read-large-500x20k', category: 'session-read', label: 'read(0) 500 x 20 KiB events (~10 MiB)', rttMs: 0, size: 500, cache: 'seeded SQLite, fresh client handle' },
        w.proc.pid ?? null,
        w.stateDir,
        async () => {
          let digest = ''
          let count = 0
          const counters = await runWithSessionProvider(w.base, 0, async (ctx) => {
            const h = await ctx.sessionPersistence.open(id, 'read')
            const res = await h.read(0)
            count = res.events.length
            digest = sha256Hex(JSON.stringify(res.events))
            await h.close()
          })
          return { counters, extra: { readEvents: count }, outputDigest: digest }
        },
      ))
    } finally { await w.stop() }
  }

  // B3c: list() across 20 vs 200 sessions
  for (const s of [20, 200]) {
    const w = await startFreshWrangler(port)
    try {
      await runWithSessionProvider(w.base, 0, async (ctx) => {
        for (let i = 0; i < s; i++) {
          const h = await ctx.sessionPersistence.create({ id: SessionId(`list-${String(i).padStart(4, '0')}`), version: 4, createdAt: i + 1, isSeeded: false })
          await h.close()
        }
      })
      rows.push(await measureRow(
        { id: `B3c-list-${s}`, category: 'session-list', label: `list() ${s} sessions`, rttMs: 0, size: s, cache: 'seeded SQLite, fresh client handle' },
        w.proc.pid ?? null,
        w.stateDir,
        async () => {
          let ids: string[] = []
          const counters = await runWithSessionProvider(w.base, 0, async (ctx) => {
            const items = await ctx.sessionPersistence.list()
            ids = items.map((x) => x.header.id).sort()
          })
          return { counters, extra: { sessionCount: ids.length }, outputDigest: sha256Hex(ids.join(',')) }
        },
      ))
    } finally { await w.stop() }
  }
}

async function benchWorkspaceSync(rows: BenchRow[]) {
  // Local mock Worker R2 server enforcing the real 25 MiB single-PUT limit
  const store = new Map<string, { body: Buffer; contentType: string; etag: string }>()
  const multiparts = new Map<string, { key: string; contentType: string; parts: Map<number, Buffer> }>()
  let uploadedBytes = 0
  let downloadedBytes = 0
  let httpOps = 0
  let rejected413 = 0

  const server = createServer((req, res) => {
    httpOps++
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const key = decodeURIComponent(url.pathname.replace(/^\/v1\/blobs\//, ''))
    const uploadId = url.searchParams.get('uploadId')
    if (req.method === 'HEAD') {
      const obj = store.get(key)
      if (!obj) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-length': String(obj.body.byteLength), 'content-type': obj.contentType, etag: obj.etag })
      res.end()
      return
    }
    if (req.method === 'POST' && url.searchParams.get('uploads') === '1') {
      const id = `mp-${Date.now()}-${Math.random().toString(36).slice(2)}`
      multiparts.set(id, { key, contentType: req.headers['content-type'] ?? 'application/octet-stream', parts: new Map() })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ uploadId: id }))
      return
    }
    if (req.method === 'POST' && uploadId && url.searchParams.get('complete') === '1') {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const mp = multiparts.get(uploadId)
        if (!mp) { res.writeHead(404); res.end(); return }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { parts: Array<{ partNumber: number }> }
        const ordered = body.parts.sort((a, b) => a.partNumber - b.partNumber).map((p) => mp.parts.get(p.partNumber)!)
        const full = Buffer.concat(ordered)
        store.set(mp.key, { body: full, contentType: mp.contentType, etag: `"${sha256Hex(full).slice(0, 16)}"` })
        multiparts.delete(uploadId)
        res.writeHead(204); res.end()
      })
      return
    }
    if (req.method === 'PUT') {
      const cl = Number(req.headers['content-length'] ?? '0')
      if (!uploadId && cl > 25 * 1024 * 1024) {
        rejected413++
        res.writeHead(413); res.end('blob too large')
        return
      }
      if (!uploadId && req.headers['if-none-match'] === '*' && store.has(key)) {
        res.writeHead(412); res.end()
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const buf = Buffer.concat(chunks)
        uploadedBytes += buf.byteLength
        if (uploadId) {
          const mp = multiparts.get(uploadId)
          const partNumber = Number(url.searchParams.get('partNumber'))
          if (!mp) { res.writeHead(404); res.end(); return }
          mp.parts.set(partNumber, buf)
          const etag = `"${sha256Hex(buf).slice(0, 16)}"`
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ partNumber, etag }))
          return
        }
        store.set(key, { body: buf, contentType: req.headers['content-type'] ?? 'application/octet-stream', etag: `"${sha256Hex(buf).slice(0, 16)}"` })
        res.writeHead(204); res.end()
      })
      return
    }
    if (req.method === 'GET') {
      const obj = store.get(key)
      if (!obj) { res.writeHead(404); res.end(); return }
      downloadedBytes += obj.body.byteLength
      res.writeHead(200, { 'content-type': obj.contentType, 'content-length': String(obj.body.byteLength), etag: obj.etag })
      res.end(obj.body)
      return
    }
    res.writeHead(404); res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const endpoint = `http://127.0.0.1:${port}`

  const runShell = async (script: string, wsDir: string): Promise<{ status: number | null; stdout: string; stderr: string }> => {
    return new Promise((resolve) => {
      const child = spawn('sh', [join(CONTAINER_DIR, script)], {
        env: { ...process.env, DSH_S2_ENDPOINT: endpoint, DSH_S2_TOKEN: 'bench-token', DSH_S2_WORKSPACE: wsDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c) => { stdout += c.toString() })
      child.stderr.on('data', (c) => { stderr += c.toString() })
      const timer = setTimeout(() => { child.kill('SIGKILL') }, 60_000)
      child.once('exit', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }) })
      child.once('error', (err) => { clearTimeout(timer); resolve({ status: 1, stdout, stderr: err.message }) })
    })
  }

  const hashTree = (root: string) => {
    const entries: string[] = []
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = join(dir, e.name)
        if (e.isDirectory()) walk(full)
        else if (e.isFile()) entries.push(`${relative(root, full)}:${sha256Hex(readFileSync(full))}`)
      }
    }
    walk(root)
    return sha256Hex(entries.join('\n'))
  }

  try {
    // 100 files (~1 MiB) and 1,000 files (~10 MiB), deterministic pseudo-random (incompressible!) content
    for (const fileCount of [100, 1000]) {
      store.clear()
      const wsDir = mkdtempSync(join(tmpdir(), `dsh-ws-${fileCount}-`))
      const restoreDir = mkdtempSync(join(tmpdir(), `dsh-rs-${fileCount}-`))
      try {
        for (let i = 0; i < fileCount; i++) {
          const dir = join(wsDir, `dir-${Math.floor(i / 25)}`)
          mkdirSync(dir, { recursive: true })
          // Deterministic 10 KiB pseudo-random content per file so compression can't cheat
          const buf = Buffer.alloc(10 * 1024)
          let x = (i + 1) * 2654435761
          for (let j = 0; j < buf.length; j += 4) {
            x ^= x << 13; x ^= x >>> 17; x ^= x << 5
            buf.writeUInt32LE(x >>> 0, j)
          }
          writeFileSync(join(dir, `f-${i}.bin`), buf)
        }
        // Initial snapshot (untimed preconditioning)
        const initSnap = await runShell('dsh-snapshot.sh', wsDir)
        if (initSnap.status !== 0) {
          rows.push({
            id: `B4-snapshot-edit-${fileCount}`, category: 'workspace-sync', label: `40B edit snapshot (${fileCount} files)`, rttMs: 0, size: fileCount,
            wallMs: 0, clientCpuMs: 0, serverCpuMs: null, clientPeakRssBytes: null, clientRetainedRssBytes: null, clientHeapUsedBytes: process.memoryUsage().heapUsed,
            serverPeakRssBytes: null, serverRetainedRssBytes: null, storedLogicalBytes: null, storedAllocatedBytes: null,
            bytesSent: 0, bytesReceived: 0, cache: 'mock R2, 25 MiB single-PUT cap', clientThreads: null, serverThreads: null, rpcs: 0,
            counters: { exitCode: initSnap.status, stderr: initSnap.stderr.slice(0, 200) }, outputDigest: null, status: 'FAIL', reason: `initial snapshot failed: ${initSnap.stderr}`,
          })
          continue
        }
        // Apply 40-byte edit to 1 file
        writeFileSync(join(wsDir, 'dir-0', 'f-0.bin'), Buffer.from('A'.repeat(40)))
        const expectedDigest = hashTree(wsDir)
        uploadedBytes = 0; downloadedBytes = 0; httpOps = 0; rejected413 = 0
        rows.push(await measureRow(
          { id: `B4-snapshot-edit-${fileCount}`, category: 'workspace-sync', label: `40B edit snapshot (${fileCount} files)`, rttMs: 0, size: fileCount, cache: 'mock R2 pre-populated with initial snapshot' },
          null, null,
          async () => {
            const r = await runShell('dsh-snapshot.sh', wsDir)
            const stored = [...store.values()].reduce((s, o) => s + o.body.byteLength, 0)
            return {
              status: r.status === 0 ? 'PASS' : 'FAIL',
              ...(r.status !== 0 ? { reason: r.stderr.trim() } : {}),
              counters: { rpcs: httpOps, bytesSent: uploadedBytes, bytesReceived: downloadedBytes, sqlStmts: null, rowsRead: null, rowsWritten: null, doJsonParses: null, latenciesMs: [] },
              extra: { storedBlobBytes: stored, rejected413 },
              outputDigest: expectedDigest,
            }
          },
        ))
        // Cold restore into empty directory
        uploadedBytes = 0; downloadedBytes = 0; httpOps = 0; rejected413 = 0
        rows.push(await measureRow(
          { id: `B4-restore-${fileCount}`, category: 'workspace-sync', label: `cold restore (${fileCount} files)`, rttMs: 0, size: fileCount, cache: 'empty target dir, mock R2' },
          null, null,
          async () => {
            const r = await runShell('dsh-restore.sh', restoreDir)
            const digest = r.status === 0 ? hashTree(restoreDir) : null
            return {
              status: r.status === 0 && digest === expectedDigest ? 'PASS' : 'FAIL',
              ...(r.status !== 0 ? { reason: r.stderr.trim() } : digest !== expectedDigest ? { reason: 'digest mismatch' } : {}),
              counters: { rpcs: httpOps, bytesSent: uploadedBytes, bytesReceived: downloadedBytes, sqlStmts: null, rowsRead: null, rowsWritten: null, doJsonParses: null, latenciesMs: [] },
              extra: { digestMatches: digest === expectedDigest ? 1 : 0 },
              outputDigest: digest,
            }
          },
        ))
      } finally {
        rmSync(wsDir, { recursive: true, force: true })
        rmSync(restoreDir, { recursive: true, force: true })
      }
    }

    // 28 MiB incompressible workspace (proves baseline fails 413!)
    store.clear()
    const bigWs = mkdtempSync(join(tmpdir(), 'dsh-ws-big-'))
    const bigRestore = mkdtempSync(join(tmpdir(), 'dsh-rs-big-'))
    try {
      const buf = Buffer.alloc(28 * 1024 * 1024)
      let x = 0x12345678
      for (let j = 0; j < buf.length; j += 4) {
        x ^= x << 13; x ^= x >>> 17; x ^= x << 5
        buf.writeUInt32LE(x >>> 0, j)
      }
      writeFileSync(join(bigWs, 'large-28m.bin'), buf)
      const expectedDigest = hashTree(bigWs)
      uploadedBytes = 0; downloadedBytes = 0; httpOps = 0; rejected413 = 0
      rows.push(await measureRow(
        { id: 'B4-snapshot-28m-cap', category: 'workspace-sync', label: '28 MiB incompressible snapshot (past 25 MiB cap)', rttMs: 0, size: 28 * 1024 * 1024, cache: 'empty mock R2, 25 MiB single-PUT cap' },
        null, null,
        async () => {
          const r = await runShell('dsh-snapshot.sh', bigWs)
          return {
            status: r.status === 0 ? 'PASS' : 'FAIL',
            ...(r.status !== 0 ? { reason: r.stderr.trim() || `exit ${r.status} (rejected413=${rejected413})` } : {}),
            counters: { rpcs: httpOps, bytesSent: uploadedBytes, bytesReceived: downloadedBytes, sqlStmts: null, rowsRead: null, rowsWritten: null, doJsonParses: null, latenciesMs: [] },
            extra: { rejected413 },
            outputDigest: r.status === 0 ? expectedDigest : null,
          }
        },
      ))
    } finally {
      rmSync(bigWs, { recursive: true, force: true })
      rmSync(bigRestore, { recursive: true, force: true })
    }
  } finally {
    server.close()
  }
}

async function benchWorkspaceDoAndAuth(rows: BenchRow[]) {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-wdo-bench-'))
  try {
    // Write a tiny stub for cloudflare:workers so esbuild can load workspace-do.ts and access.ts in Node
    const cfStub = join(workDir, 'cf-workers.mjs')
    writeFileSync(cfStub, `
export class DurableObject {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
}
export class WorkerEntrypoint {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
}
`)
    const wdoOut = join(workDir, 'workspace-do.mjs')
    const accOut = join(workDir, 'access.mjs')
    for (const [entry, out] of [
      [join(WORKER_DIR, 'src', 'workspace-do.ts'), wdoOut],
      [join(WORKER_DIR, 'src', 'access.ts'), accOut],
    ] as const) {
      const b = spawnSync(ESBUILD_BIN, [entry, '--bundle', '--platform=node', '--format=esm', `--alias:cloudflare:workers=${cfStub}`, `--outfile=${out}`], { encoding: 'utf8' })
      if (b.status !== 0) throw new Error(`esbuild failed: ${b.stderr}`)
    }
    const { WorkspaceDO } = await import(pathToFileURL(wdoOut).href) as { WorkspaceDO: new (ctx: unknown, env: unknown) => { fetch(req: Request): Promise<Response> } }
    const { accessUser } = await import(pathToFileURL(accOut).href) as { accessUser(req: Request, env: unknown): Promise<string | null> }

    // B5a & B5b: Warm requests (10 vs 100) + Cold concurrent burst (1 vs 16)
    for (const n of [10, 100]) {
      let portFetchCalls = 0
      let probeCalls = 0
      let inactivityCalls = 0
      let execCalls = 0
      let destroyCalls = 0
      const mockContainer = {
        running: false,
        images: { dsh: 'dsh:test' },
        async interceptOutboundHttp() {},
        start() { this.running = true },
        async setInactivityTimeout() { inactivityCalls++ },
        async destroy() { destroyCalls++; this.running = false },
        monitor() { return new Promise(() => {}) },
        async exec() {
          execCalls++
          return { async output() { return { stdout: Buffer.from('a'.repeat(43)), stderr: Buffer.alloc(0), exitCode: 0 } } }
        },
        getTcpPort() {
          return {
            async fetch(input: RequestInfo | URL) {
              portFetchCalls++
              const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
              if (u.searchParams.has('token')) {
                return new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-mock=signed; HttpOnly; Path=/' } })
              }
              if (u.pathname === '/' && u.host === 'dev.dsh.example' && portFetchCalls > 1) {
                probeCalls++
              }
              return new Response('ok', { status: 200 })
            },
          }
        },
      }
      const memStore = new Map<string, unknown>()
      const mockCtx = {
        id: { name: 'ws:dev@example.com' },
        container: mockContainer,
        exports: { InternalAPI: () => ({}) },
        blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
        storage: {
          get: async (k: string) => memStore.get(k),
          put: async (k: string, v: unknown) => { memStore.set(k, v) },
          delete: async (k: string) => { memStore.delete(k) },
          setAlarm: async () => {},
          deleteAlarm: async () => {},
        },
      }
      const mockEnv = { BASE_DOMAIN: 'dsh.example', S2_SERVICE_SECRET: 'bench-secret-0123456789' }
      const wdo = new WorkspaceDO(mockCtx, mockEnv)
      // Untimed cold boot so we measure warm steady-state amplification cleanly
      await wdo.fetch(new Request('http://dev.dsh.example/api/ping', { headers: { 'x-dsh-handle': 'dev' } }))
      portFetchCalls = 0; probeCalls = 0; inactivityCalls = 0; execCalls = 0; destroyCalls = 0

      rows.push(await measureRow(
        { id: `B5a-proxy-warm-${n}`, category: 'proxy-auth', label: `WorkspaceDO warm proxy x${n}`, rttMs: 0, size: n, cache: 'warm running container + cached cookie' },
        null, null,
        async () => {
          for (let i = 0; i < n; i++) {
            const res = await wdo.fetch(new Request('http://dev.dsh.example/api/data', { headers: { 'x-dsh-handle': 'dev' } }))
            await res.text()
          }
          return {
            counters: { rpcs: portFetchCalls, bytesSent: 0, bytesReceived: n * 2, sqlStmts: null, rowsRead: null, rowsWritten: null, doJsonParses: null, latenciesMs: [] },
            extra: { portFetchCalls, probeCalls, inactivityCalls, execCalls, destroyCalls },
            outputDigest: sha256Hex(`ok:${n}`),
          }
        },
      ))
    }

    // B5b: Cold concurrent burst (1 vs 16)
    for (const c of [1, 16]) {
      let portFetchCalls = 0
      let execCalls = 0
      let destroyCalls = 0
      const mockContainer = {
        running: false,
        images: { dsh: 'dsh:test' },
        async interceptOutboundHttp() {},
        start() { this.running = true },
        async setInactivityTimeout() {},
        async destroy() { destroyCalls++; this.running = false },
        monitor() { return new Promise(() => {}) },
        async exec() {
          execCalls++
          await delay(20)
          return { async output() { return { stdout: Buffer.from('b'.repeat(43)), stderr: Buffer.alloc(0), exitCode: 0 } } }
        },
        getTcpPort() {
          return {
            async fetch(input: RequestInfo | URL) {
              portFetchCalls++
              const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
              if (u.searchParams.has('token')) {
                return new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-mock=signed; HttpOnly; Path=/' } })
              }
              return new Response('ok', { status: 200 })
            },
          }
        },
      }
      const memStore = new Map<string, unknown>()
      const mockCtx = {
        id: { name: 'ws:dev@example.com' },
        container: mockContainer,
        exports: { InternalAPI: () => ({}) },
        blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
        storage: {
          get: async (k: string) => memStore.get(k),
          put: async (k: string, v: unknown) => { memStore.set(k, v) },
          delete: async (k: string) => { memStore.delete(k) },
          setAlarm: async () => {},
          deleteAlarm: async () => {},
        },
      }
      const wdo = new WorkspaceDO(mockCtx, { BASE_DOMAIN: 'dsh.example', S2_SERVICE_SECRET: 'bench-secret-0123456789' })
      rows.push(await measureRow(
        { id: `B5b-proxy-cold-burst-${c}`, category: 'proxy-auth', label: `WorkspaceDO cold concurrent burst x${c}`, rttMs: 0, size: c, cache: 'cold stopped container, 20ms exec latency' },
        null, null,
        async () => {
          const results = await Promise.all(Array.from({ length: c }, () => wdo.fetch(new Request('http://dev.dsh.example/api/data', { headers: { 'x-dsh-handle': 'dev' } }))))
          for (const r of results) await r.text()
          return {
            counters: { rpcs: portFetchCalls, bytesSent: 0, bytesReceived: c * 2, sqlStmts: null, rowsRead: null, rowsWritten: null, doJsonParses: null, latenciesMs: [] },
            extra: { portFetchCalls, execCalls, destroyCalls },
            outputDigest: sha256Hex(`burst:${c}`),
          }
        },
      ))
    }

    // B5c: Access JWT verification (10 vs 100 requests — counts RSA importKey calls!)
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }
    const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url')
    const header = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1' }))
    const payload = b64u(JSON.stringify({ iss: 'https://team.cloudflareaccess.com', aud: ['aud-1'], email: 'dev@example.com', exp: Math.floor(Date.now() / 1000) + 3600 }))
    const sig = b64u(sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey))
    const jwt = `${header}.${payload}.${sig}`
    const envJwt = { ACCESS_TEAM: 'team.cloudflareaccess.com', ACCESS_AUD: 'aud-1' }

    const nativeFetch = globalThis.fetch
    const nativeImportKey = globalThis.crypto.subtle.importKey.bind(globalThis.crypto.subtle)
    for (const n of [10, 100]) {
      let jwksFetches = 0
      let importKeyCalls = 0
      globalThis.fetch = (async () => {
        jwksFetches++
        return Response.json({ keys: [jwk] })
      }) as typeof fetch
      ;(globalThis.crypto.subtle as { importKey: typeof nativeImportKey }).importKey = (async (...args: Parameters<typeof nativeImportKey>) => {
        importKeyCalls++
        return nativeImportKey(...args)
      }) as typeof nativeImportKey
      try {
        rows.push(await measureRow(
          { id: `B5c-access-jwt-${n}`, category: 'proxy-auth', label: `accessUser() RS256 verify x${n}`, rttMs: 0, size: n, cache: '5-min JWKS cache' },
          null, null,
          async () => {
            let ok = 0
            for (let i = 0; i < n; i++) {
              const req = new Request('https://dsh.example/', {
                headers: { 'cf-access-authenticated-user-email': 'dev@example.com', 'cf-access-jwt-assertion': jwt },
              })
              if (await accessUser(req, envJwt) === 'dev@example.com') ok++
            }
            return {
              counters: { rpcs: jwksFetches, bytesSent: 0, bytesReceived: 0, sqlStmts: null, rowsRead: null, rowsWritten: null, doJsonParses: null, latenciesMs: [] },
              extra: { jwksFetches, importKeyCalls, okCount: ok },
              outputDigest: sha256Hex(`jwt:${ok}`),
            }
          },
        ))
      } finally {
        globalThis.fetch = nativeFetch
        ;(globalThis.crypto.subtle as { importKey: typeof nativeImportKey }).importKey = nativeImportKey
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

async function benchExtraProviders(arm: string, port: number, rows: BenchRow[]) {
  // B6: storage-do / credentials-kv / attachment-r2 / spill-r2
  const storageImpl = readFileSync(join(RUNTIME_DIR, 'packages', 'storage-do', 'src', 'index.ts'), 'utf8')
  if (storageImpl.includes('TODO: DoStorageBackend.kv.open')) {
    for (const [id, label, size] of [
      ['B6a-storage-loadall-100', 'storage-do loadAll 100 records', 100],
      ['B6a-storage-loadall-1000', 'storage-do loadAll 1000 records', 1000],
      ['B6b-attachment-dedup-10x256k', 'attachment-r2 10 identical 256 KiB saves', 10],
      ['B6c-spill-range-4k-from-2m', 'spill-r2 4 KiB range read from 2 MiB spill', 4096],
    ] as const) {
      rows.push({
        id, category: 'providers', label, status: 'NOT_RUN', reason: `unimplemented stub on arm=${arm}`,
        rttMs: 0, size, wallMs: 0, clientCpuMs: 0, serverCpuMs: null,
        clientPeakRssBytes: null, clientRetainedRssBytes: null, clientHeapUsedBytes: process.memoryUsage().heapUsed,
        serverPeakRssBytes: null, serverRetainedRssBytes: null, storedLogicalBytes: null, storedAllocatedBytes: null,
        bytesSent: 0, bytesReceived: 0, cache: 'none', clientThreads: null, serverThreads: null, rpcs: 0,
        counters: {}, outputDigest: null,
      })
    }
    return
  }

  // Real workerd benchmarks for implemented providers
  const { apply: applyStorage } = await import(pathToFileURL(join(RUNTIME_DIR, 'packages', 'storage-do', 'src', 'index.ts')).href)
  const { apply: applyAttachment } = await import(pathToFileURL(join(RUNTIME_DIR, 'packages', 'attachment-r2', 'src', 'index.ts')).href)
  const { apply: applySpill } = await import(pathToFileURL(join(RUNTIME_DIR, 'packages', 'spill-r2', 'src', 'index.ts')).href)
  const { S2Client } = await import(pathToFileURL(join(RUNTIME_DIR, 'packages', 's2-core', 'src', 'index.ts')).href)
  void applySpill

  for (const n of [100, 1000]) {
    const w = await startFreshWrangler(port)
    try {
      const nativeFetch = globalThis.fetch
      const seedCounters = makeHttpCounters()
      globalThis.fetch = makeInstrumentedFetch(nativeFetch, seedCounters, 0)
      const client = new S2Client({ endpoint: w.base })
      for (let i = 0; i < n; i++) {
        await client.putStorageRecord('bench_unit', 'items', `k_${i}`, { i, v: 'x'.repeat(64) }, 1)
      }
      globalThis.fetch = nativeFetch

      rows.push(await measureRow(
        { id: `B6a-storage-loadall-${n}`, category: 'providers', label: `storage-do loadAll ${n} records`, rttMs: 0, size: n, cache: 'seeded DO SQLite' },
        w.proc.pid ?? null,
        w.stateDir,
        async () => {
          const counters = makeHttpCounters()
          globalThis.fetch = makeInstrumentedFetch(nativeFetch, counters, 0)
          try {
            const ctx = new Context()
            const storageReg = new Map<string, { kv: { open(d: unknown): Promise<{ loadAll(): Promise<{ tables: Record<string, Record<string, unknown>> }>; close(): Promise<void> }> }; close(): Promise<void> }>()
            ;(ctx as unknown as { storage: { backend: { register(name: string, b: unknown): () => void } } }).storage = {
              backend: { register(name: string, b: unknown) { storageReg.set(name, b as never); return () => storageReg.delete(name) } },
            }
            applyStorage(ctx, { endpoint: w.base })
            const backend = storageReg.get('do')!
            const unit = await backend.kv.open({ name: 'bench_unit', version: 1, tables: ['items'], hasGlobal: false })
            const snap = await unit.loadAll()
            const count = Object.keys(snap.tables['items'] ?? {}).length
            await unit.close()
            await backend.close()
            return { counters, extra: { loadedRecords: count }, outputDigest: sha256Hex(`kv:${count}`) }
          } finally {
            globalThis.fetch = nativeFetch
          }
        },
      ))
    } finally { await w.stop() }
  }

  // B6b: CAS attachment dedup (10 identical valid 256 KiB PNGs -> 1 upload, 9 HEAD hits!)
  {
    const w = await startFreshWrangler(port)
    try {
      // Minimal valid 1x1 PNG header padded with a tEXt chunk to ~256 KiB
      const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89])
      const padData = Buffer.alloc(256 * 1024, 0x41)
      const chunkLen = Buffer.alloc(4); chunkLen.writeUInt32BE(padData.byteLength)
      const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
      const png = new Uint8Array(Buffer.concat([pngHeader, chunkLen, Buffer.from('tEXt'), padData, Buffer.alloc(4), iend]))
      const nativeFetch = globalThis.fetch
      rows.push(await measureRow(
        { id: 'B6b-attachment-dedup-10x256k', category: 'providers', label: 'attachment-r2 10 identical 256 KiB saves', rttMs: 0, size: 10, cache: 'empty R2 bucket' },
        w.proc.pid ?? null,
        w.stateDir,
        async () => {
          const counters = makeHttpCounters()
          globalThis.fetch = makeInstrumentedFetch(nativeFetch, counters, 0)
          try {
            const ctx = new Context()
            applyAttachment(ctx, { endpoint: w.base })
            await delay(10)
            let lastId = ''
            for (let i = 0; i < 10; i++) {
              const ref = await ctx.attachments.saveImage({ data: png, mediaType: 'image/png', name: `dup-${i}.png` })
              lastId = ref.attachmentId
            }
            return { counters, extra: { attachmentId: lastId }, outputDigest: sha256Hex(lastId) }
          } finally {
            globalThis.fetch = nativeFetch
          }
        },
      ))
    } finally { await w.stop() }
  }

  // B6c: 4 KiB Range read from 2 MiB spill
  {
    const w = await startFreshWrangler(port)
    try {
      const payload = '0123456789abcdef'.repeat((2 * 1024 * 1024) / 16)
      const nativeFetch = globalThis.fetch
      const client = new S2Client({ endpoint: w.base })
      globalThis.fetch = makeInstrumentedFetch(nativeFetch, makeHttpCounters(), 0)
      await client.putBlob('spill/bench/big.txt', new TextEncoder().encode(payload), 'text/plain')
      globalThis.fetch = nativeFetch

      rows.push(await measureRow(
        { id: 'B6c-spill-range-4k-from-2m', category: 'providers', label: 'spill-r2 4 KiB range read from 2 MiB spill', rttMs: 0, size: 4096, cache: 'seeded R2 bucket' },
        w.proc.pid ?? null,
        w.stateDir,
        async () => {
          const counters = makeHttpCounters()
          globalThis.fetch = makeInstrumentedFetch(nativeFetch, counters, 0)
          try {
            const slice = await client.getBlobRange('spill/bench/big.txt', 1024 * 1024, 1024 * 1024 + 4096 - 1)
            return { counters, extra: { rangeBytes: slice.byteLength }, outputDigest: sha256Hex(slice) }
          } finally {
            globalThis.fetch = nativeFetch
          }
        },
      ))
    } finally { await w.stop() }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: RUNTIME_DIR, encoding: 'utf8' }).stdout.trim()
  const rows: BenchRow[] = []
  console.log(`[bench] arm=${args.arm} commit=${commit} node=${process.version}`)
  await benchSessionSuite(args.port, rows)
  await benchWorkspaceSync(rows)
  await benchWorkspaceDoAndAuth(rows)
  await benchExtraProviders(args.arm, args.port + 1, rows)

  const receipt = {
    arm: args.arm,
    commit,
    timestamp: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    requireNote: Boolean(createRequire(import.meta.url)),
    rows,
  }
  mkdirSync(dirname(resolve(args.out)), { recursive: true })
  writeFileSync(args.out, JSON.stringify(receipt, null, 2))
  for (const r of rows) {
    console.log(`${r.status.padEnd(7)} ${r.id.padEnd(32)} wall=${r.wallMs.toFixed(1).padStart(7)}ms rpcs=${String(r.rpcs).padStart(4)} sent=${r.bytesSent}B recv=${r.bytesReceived}B${r.reason ? ` (${r.reason})` : ''}`)
  }
    console.log(`[bench] wrote ${args.out}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
