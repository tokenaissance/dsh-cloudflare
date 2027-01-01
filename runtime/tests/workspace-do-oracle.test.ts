import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const __dirname = dirname(fileURLToPath(import.meta.url))
const RUNTIME_DIR = resolve(__dirname, '..')
const WORKER_DIR = join(RUNTIME_DIR, 'worker')
const ESBUILD_BIN = join(RUNTIME_DIR, 'node_modules', '.pnpm', '@esbuild+linux-x64@0.28.2', 'node_modules', '@esbuild', 'linux-x64', 'bin', 'esbuild')

async function loadWorkspaceDo() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-wdo-oracle-'))
  const stub = join(dir, 'cf-workers.mjs')
  writeFileSync(stub, `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`)
  const out = join(dir, 'workspace-do.mjs')
  const r = spawnSync(ESBUILD_BIN, [join(WORKER_DIR, 'src', 'workspace-do.ts'), '--bundle', '--platform=node', '--format=esm', `--alias:cloudflare:workers=${stub}`, `--outfile=${out}`], { encoding: 'utf8' })
  if (r.status !== 0) { rmSync(dir, { recursive: true, force: true }); throw new Error(`esbuild failed: ${r.stderr}`) }
  return import(pathToFileURL(out).href).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeHarness() {
  const stats = {
    startCalls: 0,
    destroyCalls: 0,
    execCalls: 0,
    execArgvs: [] as string[][],
    inactivityCalls: 0,
    portFetchCalls: 0,
    probeCalls: 0,
    leakedHeaders: [] as string[],
    seenAuthorities: [] as string[],
    token: 't'.repeat(43),
    cookieVal: 'dsh-auth-abc=sig1',
    app401Paths: new Set<string>(['/api/bad-origin']),
    forceDeadAuth: false,
    execDelayMs: 15,
    exitTrigger: null as null | (() => void),
  }
  const store = new Map<string, unknown>()
  const container = {
    running: false,
    images: { dsh: 'dsh:test' },
    async interceptOutboundHttp() {},
    start() { stats.startCalls++; this.running = true },
    async setInactivityTimeout() { stats.inactivityCalls++ },
    async destroy() { stats.destroyCalls++; this.running = false },
    monitor() { return new Promise<void>((resolve) => { stats.exitTrigger = resolve }) },
    async exec(argv: string[]) {
      stats.execCalls++
      stats.execArgvs.push(argv)
      await delay(stats.execDelayMs)
      return {
        async output() {
          return { stdout: Buffer.from(stats.forceDeadAuth ? '' : stats.token), stderr: Buffer.alloc(0), exitCode: stats.forceDeadAuth ? 1 : 0 }
        },
      }
    },
    getTcpPort() {
      return {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          stats.portFetchCalls++
          const req = input instanceof Request ? input : new Request(String(input), init)
          const u = new URL(req.url)
          stats.seenAuthorities.push(u.host)
          for (const h of ['authorization', 'proxy-authorization', 'cf-access-jwt-assertion', 'cf-access-authenticated-user-email', 'x-dev-user', 'x-dsh-handle', 'x-dsh-owner']) {
            if (req.headers.has(h)) stats.leakedHeaders.push(h)
          }
          if (u.searchParams.has('token')) {
            return new Response(null, { status: 303, headers: { 'set-cookie': `${stats.cookieVal}; HttpOnly; Path=/` } })
          }
          if (u.pathname === '/' && !req.headers.get('cookie')) {
            stats.probeCalls++
            return new Response('login', { status: 401 })
          }
          if (stats.app401Paths.has(u.pathname)) {
            return new Response('bad origin', { status: 401 })
          }
          if (req.headers.get('cookie') !== stats.cookieVal) {
            return new Response('stale cookie', { status: 401 })
          }
          return new Response('ok', { status: 200 })
        },
      }
    },
  }
  const ctx = {
    id: { name: 'ws:alice@example.com' },
    container,
    exports: { InternalAPI: () => ({}) },
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
    storage: {
      get: async (k: string) => store.get(k),
      put: async (k: string, v: unknown) => { store.set(k, v) },
      delete: async (k: string) => { store.delete(k) },
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
  }
  const env = { BASE_DOMAIN: 'dsh.example', S2_SERVICE_SECRET: 'secret-0123456789' }
  return { stats, store, container, ctx, env }
}

test('WorkspaceDO Oracle: W1 zero auth leak, W2 single-flight start/exec, W3 zero destroy on app 401, warm 1-hop pin, hibernation hydration', async () => {
  const { WorkspaceDO } = await loadWorkspaceDo()
  const h = makeHarness()
  const wdo = new WorkspaceDO(h.ctx, h.env)

  // W2: 25 concurrent cold requests -> 1 start, 1 exec (direct `cat`, no `sh -c`!)
  const cold = await Promise.all(Array.from({ length: 25 }, () =>
    wdo.fetch(new Request('http://dev.dsh.example/api/ping', {
      headers: {
        'x-dsh-handle': 'dev',
        'x-dsh-owner': 'alice@example.com',
        authorization: 'Bearer user-secret',
        'cf-access-jwt-assertion': 'jwt-secret',
        cookie: 'better-auth=secret',
      },
    })),
  ))
  for (const r of cold) assert.equal(r.status, 200)
  assert.equal(h.stats.startCalls, 1)
  assert.equal(h.stats.execCalls, 1)
  assert.deepEqual(h.stats.execArgvs[0], ['cat', '/tmp/dsh-token'])
  assert.deepEqual(h.stats.leakedHeaders, [])

  // Warm proxy pin: 100 warm requests -> EXACTLY 100 port fetches, 0 probes, 0 inactivityTimeout RPCs!
  h.stats.portFetchCalls = 0
  h.stats.probeCalls = 0
  h.stats.inactivityCalls = 0
  for (let i = 0; i < 100; i++) {
    const r = await wdo.fetch(new Request('http://dev.dsh.example/api/data', { headers: { 'x-dsh-handle': 'dev' } }))
    assert.equal(r.status, 200)
  }
  assert.equal(h.stats.portFetchCalls, 100)
  assert.equal(h.stats.probeCalls, 0)
  assert.equal(h.stats.inactivityCalls, 0)

  // W3: 10 concurrent app-level 401s (same valid cookie) -> ZERO container destroy() calls!
  const app401s = await Promise.all(Array.from({ length: 10 }, () =>
    wdo.fetch(new Request('http://dev.dsh.example/api/bad-origin', { headers: { 'x-dsh-handle': 'dev' } })),
  ))
  for (const r of app401s) assert.equal(r.status, 401)
  assert.equal(h.stats.destroyCalls, 0)
  assert.equal(h.container.running, true)

  // Stale cookie rotated inside container -> single-flight refresh succeeds with 0 destroy()!
  h.stats.cookieVal = 'dsh-auth-abc=sig2'
  h.stats.token = 'u'.repeat(43)
  h.stats.execCalls = 0
  const recovered = await Promise.all(Array.from({ length: 10 }, () =>
    wdo.fetch(new Request('http://dev.dsh.example/api/ok', { headers: { 'x-dsh-handle': 'dev' } })),
  ))
  for (const r of recovered) assert.equal(r.status, 200)
  assert.equal(h.stats.destroyCalls, 0)
  assert.equal(h.stats.execCalls, 1)

  // Dead auth (exchange returns null) -> 10 concurrent 401s destroy container AT MOST ONCE!
  h.stats.cookieVal = 'dsh-auth-abc=sig3'
  h.stats.forceDeadAuth = true
  h.stats.destroyCalls = 0
  const deadBurst = await Promise.all(Array.from({ length: 10 }, () =>
    wdo.fetch(new Request('http://dev.dsh.example/api/ok', { headers: { 'x-dsh-handle': 'dev' } })),
  ))
  assert.equal(h.stats.destroyCalls, 1)
  assert.ok(deadBurst.length === 10)

  // Hibernation recovery: new WorkspaceDO over same storage re-applies inactivity timeout and preserves handle!
  h.stats.inactivityCalls = 0
  h.container.running = true
  h.stats.forceDeadAuth = false
  h.stats.token = 'w'.repeat(43)
  const woken = new WorkspaceDO({ ...h.ctx, id: { name: undefined } }, h.env)
  await delay(10)
  assert.equal(h.stats.inactivityCalls, 1)
  const afterWake = await woken.fetch(new Request('http://dev.dsh.example/api/ok'))
  assert.equal(afterWake.status, 200)
  assert.equal(h.stats.seenAuthorities[h.stats.seenAuthorities.length - 1], 'dev.dsh.example')
})
