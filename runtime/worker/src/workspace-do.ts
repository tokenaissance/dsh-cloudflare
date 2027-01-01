/**
 * One container per user, using the Durable Object Container API.
 *
 * Optimizations & security/concurrency fixes:
 * - `this.ready` flag eliminates redundant warm `setInactivityTimeout()` RPCs and
 *   wasted `GET /` SPA readiness probes (warm requests: 2 HTTP + 1 control -> 1 HTTP).
 * - Constructor hydrates persisted `userId` and `handle` across DO hibernation,
 *   re-applies `setInactivityTimeout()`, and attaches `container.monitor()`.
 * - Single-flight `exchanging` map per `(containerGen, authority)` eliminates
 *   N-way `container.exec` cookie storms.
 * - Generation-fenced single-flight `recover()` with 15s cooldown prevents
 *   401 thundering herds from destroying freshly started containers.
 * - Application-level 401s (where cookie is unchanged & valid) return 401
 *   directly — NEVER calling `container.destroy()`.
 * - Zero `request.clone()` OOM: GET/HEAD/WS forward directly; bodies <= 256 KiB
 *   buffer once into ArrayBuffer for clean 1-retry; larger/streaming bodies
 *   forward without buffering.
 * - Strips all auth/Access/proxy headers before forwarding into the container.
 * - Mints scoped expiring v2 service tokens bound to `containerInstanceId`.
 * - Adaptive readiness backoff (50ms -> 100ms -> 200ms) + early exit detection.
 * - Optional `alarm()` keepalive refreshes timeout while running.
 */
import { DurableObject } from 'cloudflare:workers'
import { scheduler } from 'node:timers/promises'
import { mintServiceToken } from './access'
import type { Env } from './env'
import { fetchDshCookie } from './session-cookie'

const PORT = 8080
const DEFAULT_INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000
const MAX_INACTIVITY_TIMEOUT_MS = 6 * 60 * 60 * 1000
const FALLBACK_AUTHORITY = 'container'
const MAX_RETRY_BODY_BYTES = 256 * 1024
const DESTRUCTIVE_RECOVERY_COOLDOWN_MS = 15_000
const DIGITS_RE = /^\d+$/

const STRIP_TO_CONTAINER = [
  'cookie',
  'authorization',
  'proxy-authorization',
  'cf-access-jwt-assertion',
  'cf-access-authenticated-user-email',
  'cf-access-client-id',
  'cf-access-client-secret',
  'x-dev-user',
  'x-dsh-handle',
  'x-dsh-owner',
  'x-dsh-user',
] as const

const ALLOWED_TIERS = new Set(['lite', 'basic', 'standard-1', 'standard-2', 'standard-3', 'standard-4', 'dev', 'standard'])

/** A log-safe error message: anything that looks like a launch token is redacted. */
function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/token=[^\s&"']+/g, 'token=***')
}

export class WorkspaceDO extends DurableObject<Env> {
  private starting: Promise<void> | undefined
  private recovering: Promise<void> | undefined
  private ready = false
  private containerGen = 0
  private lastDestroyAt = 0
  private monitoring = false
  private containerExited = false
  private containerInstanceId: string | undefined
  private readonly cookies = new Map<string, { value: string; gen: number }>()
  private readonly exchanging = new Map<string, Promise<string | undefined>>()
  private startedAt?: number
  private handle?: string
  private persistedUserId?: string

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    void ctx.blockConcurrencyWhile(async () => {
      this.persistedUserId = await ctx.storage.get<string>('userId')
      this.handle = await ctx.storage.get<string>('handle')
      this.containerInstanceId = await ctx.storage.get<string>('containerInstanceId')
      if (ctx.container?.running) {
        await ctx.container.setInactivityTimeout(this.inactivityTimeoutMs()).catch(() => {})
        this.watchContainer()
      }
    })
  }

  private inactivityTimeoutMs(): number {
    const raw = this.env.DSH_INACTIVITY_TIMEOUT_MS
    if (raw && DIGITS_RE.test(raw)) {
      const n = Number(raw)
      if (n > 0 && n <= MAX_INACTIVITY_TIMEOUT_MS) return n
    }
    return DEFAULT_INACTIVITY_TIMEOUT_MS
  }

  private instanceTier(): 'lite' | 'basic' | 'standard-1' | 'standard-2' | 'standard-3' | 'standard-4' {
    const tier = this.env.DSH_CONTAINER_INSTANCE?.trim().toLowerCase()
    if (tier && ALLOWED_TIERS.has(tier)) {
      if (tier === 'dev') return 'lite'
      if (tier === 'standard') return 'standard-1'
      return tier as 'lite' | 'basic' | 'standard-1' | 'standard-2' | 'standard-3' | 'standard-4'
    }
    return 'lite'
  }

  private get userId(): string {
    return this.persistedUserId || this.ctx.id.name?.replace(/^ws:/, '') || ''
  }

  private authorityFor(handle: string | null | undefined): string {
    const base = this.env.BASE_DOMAIN?.toLowerCase()
    return handle && base ? `${handle.toLowerCase()}.${base}` : FALLBACK_AUTHORITY
  }

  private watchContainer(): void {
    const container = this.ctx.container
    if (!container || this.monitoring) return
    this.monitoring = true
    this.containerExited = false
    const seenGen = this.containerGen
    const p = container.monitor?.()
    if (!p) { this.monitoring = false; return }
    void p.then(
      () => { this.onContainerExit(seenGen) },
      () => { this.onContainerExit(seenGen) },
    )
  }

  private onContainerExit(seenGen: number): void {
    if (seenGen !== this.containerGen) return
    this.monitoring = false
    this.containerExited = true
    this.ready = false
    this.cookies.clear()
    this.startedAt = undefined
  }

  async alarm(): Promise<void> {
    const container = this.ctx.container
    if (container?.running) {
      await container.setInactivityTimeout(this.inactivityTimeoutMs()).catch(() => {})
      await this.ctx.storage.setAlarm(Date.now() + Math.min(10 * 60_000, this.inactivityTimeoutMs())).catch(() => {})
    }
  }

  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container!
    const incomingOwner = request.headers.get('x-dsh-owner')?.toLowerCase()
    if (incomingOwner && incomingOwner !== this.persistedUserId) {
      this.persistedUserId = incomingOwner
      void this.ctx.storage.put('userId', incomingOwner).catch(() => {})
    }
    const handle = request.headers.get('x-dsh-handle')?.toLowerCase() || null
    if (handle && handle !== this.handle) {
      this.handle = handle
      void this.ctx.storage.put('handle', handle).catch(() => {})
    }
    const authority = this.authorityFor(handle ?? this.handle)

    if (!container.running) {
      this.ready = false
      this.cookies.clear()
      this.startedAt = undefined
    }

    // Fast path: skip ensureStarted() & setInactivityTimeout() & probe on warm requests!
    if (!container.running || !this.ready) {
      await this.ensureStarted()
    }

    const seenGen = this.containerGen
    let cookie = this.cookies.get(authority)
    if (!cookie || cookie.gen !== seenGen) {
      const minted = await this.exchangeCookieSingleFlight(container, authority, seenGen)
      if (minted) cookie = { value: minted, gen: seenGen }
    }

    return this.forwardWithAuth(request, container, authority, seenGen, cookie?.value)
  }

  private async bufferRetryableBody(request: Request): Promise<{ kind: 'none' } | { kind: 'buffered'; bytes: ArrayBuffer } | { kind: 'stream' }> {
    if (request.body === null || request.method === 'GET' || request.method === 'HEAD') return { kind: 'none' }
    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') return { kind: 'none' }
    const cl = request.headers.get('content-length')
    if (cl && DIGITS_RE.test(cl)) {
      const len = Number(cl)
      if (Number.isSafeInteger(len) && len <= MAX_RETRY_BODY_BYTES) {
        return { kind: 'buffered', bytes: await request.arrayBuffer() }
      }
    }
    return { kind: 'stream' }
  }

  private buildForwardedRequest(
    original: Request,
    bodyState: { kind: 'none' } | { kind: 'buffered'; bytes: ArrayBuffer } | { kind: 'stream' },
    authority: string,
    cookie?: string,
  ): Request {
    const url = new URL(original.url)
    url.protocol = 'http:'
    url.host = authority
    const headers = new Headers(original.headers)
    if (headers.get('host') !== authority) headers.delete('host')
    // Strip ALL user/Access/internal identity headers before entering container!
    for (const h of STRIP_TO_CONTAINER) headers.delete(h)
    if (cookie) headers.set('cookie', cookie)
    if (bodyState.kind === 'buffered') {
      return new Request(url, { method: original.method, headers, body: bodyState.bytes, redirect: original.redirect })
    }
    if (bodyState.kind === 'none') {
      return new Request(url, { method: original.method, headers, redirect: original.redirect })
    }
    return new Request(url, { method: original.method, headers, body: original.body, redirect: original.redirect })
  }

  /** Forward with the DSH cookie; single-flight refresh on 401; never destroy on app-level 401. */
  private async forwardWithAuth(
    request: Request,
    container: Container,
    authority: string,
    seenGen: number,
    usedCookie: string | undefined,
  ): Promise<Response> {
    const bodyState = await this.bufferRetryableBody(request)
    let response: Response
    try {
      response = await container.getTcpPort(PORT).fetch(this.buildForwardedRequest(request, bodyState, authority, usedCookie))
    } catch (err) {
      // Transport failure means container may have crashed: clear ready flag so next call probes.
      if (this.containerGen === seenGen) this.ready = false
      throw err
    }

    if (response.status !== 401) return response
    // Non-retryable streaming bodies cannot be replayed without buffering in 128 MB DO RAM.
    if (bodyState.kind === 'stream') {
      void this.exchangeCookieSingleFlight(container, authority, seenGen).catch(() => {})
      return response
    }

    // Did another concurrent request already rotate the cookie or generation?
    const latest = this.cookies.get(authority)
    if (latest && (latest.gen !== seenGen || latest.value !== usedCookie)) {
      await this.discard(response)
      return container.getTcpPort(PORT).fetch(this.buildForwardedRequest(request, bodyState, authority, latest.value))
    }

    // Re-exchange single-flight against the same container generation.
    const refreshed = await this.exchangeCookieSingleFlight(container, authority, seenGen, true)
    if (refreshed && refreshed === usedCookie && container.running) {
      // Same launch token -> same valid cookie -> this is an application-level 401 (e.g., Origin check).
      // DO NOT destroy the running container!
      return response
    }
    if (refreshed) {
      await this.discard(response)
      return container.getTcpPort(PORT).fetch(this.buildForwardedRequest(request, bodyState, authority, refreshed))
    }

    // Cookie exchange returned null (launch token / DSH auth is genuinely dead).
    // Guard destructive recovery with generation fencing + single-flight + cooldown.
    if (this.containerGen !== seenGen) {
      await this.discard(response)
      const cur = this.cookies.get(authority)
      return container.getTcpPort(PORT).fetch(this.buildForwardedRequest(request, bodyState, authority, cur?.value))
    }
    if (Date.now() - this.lastDestroyAt < DESTRUCTIVE_RECOVERY_COOLDOWN_MS) {
      return response
    }
    await this.discard(response)
    await this.recoverSingleFlight(container, seenGen)
    const newGen = this.containerGen
    const newCookie = await this.exchangeCookieSingleFlight(container, authority, newGen)
    return container.getTcpPort(PORT).fetch(this.buildForwardedRequest(request, bodyState, authority, newCookie))
  }

  private recoverSingleFlight(container: Container, seenGen: number): Promise<void> {
    if (this.recovering) return this.recovering
    if (this.containerGen !== seenGen) return Promise.resolve()
    this.recovering = (async () => {
      if (this.containerGen !== seenGen) return
      this.lastDestroyAt = Date.now()
      this.ready = false
      this.cookies.clear()
      this.startedAt = undefined
      this.containerGen++
      await container.destroy().catch(() => {})
      await this.ensureStarted()
    })().finally(() => { this.recovering = undefined })
    return this.recovering
  }

  private async discard(response: Response): Promise<void> {
    try { await response.body?.cancel() } catch { /* ignore */ }
  }

  private portFor(
    container: Container,
    authority: string,
  ): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } {
    const port = container.getTcpPort(PORT)
    return {
      fetch(input, init) {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        url.host = authority
        return port.fetch(url, init)
      },
    }
  }

  private exchangeCookieSingleFlight(
    container: Container,
    authority: string,
    gen: number,
    force = false,
  ): Promise<string | undefined> {
    if (!force) {
      const existing = this.cookies.get(authority)
      if (existing && existing.gen === gen) return Promise.resolve(existing.value)
    }
    const key = `${gen}:${authority}`
    const inflight = this.exchanging.get(key)
    if (inflight) return inflight
    const work = this.runExchangeCookie(container, authority, gen).finally(() => {
      this.exchanging.delete(key)
    })
    this.exchanging.set(key, work)
    return work
  }

  private async runExchangeCookie(container: Container, authority: string, gen: number): Promise<string | undefined> {
    const port = this.portFor(container, authority)
    let firstError: unknown
    for (let attempt = 0; attempt < 25; attempt++) {
      if (gen !== this.containerGen || this.containerExited) return undefined
      try {
        const cookie = await fetchDshCookie((argv) => container.exec(argv), port)
        if (cookie) {
          if (gen === this.containerGen) {
            this.cookies.set(authority, { value: cookie, gen })
          }
          return cookie
        }
      } catch (error) {
        if (firstError === undefined) firstError = error
        if (attempt === 24) {
          console.warn('dsh auth: launch-token exchange failed:', errorMessage(firstError), 'final:', errorMessage(error))
        }
      }
      if (attempt < 24) {
        const backoff = attempt < 4 ? 50 : attempt < 10 ? 100 : 200
        await scheduler.wait(backoff)
      }
    }
    console.warn('dsh auth: no session cookie after 25 attempts')
    return undefined
  }

  private ensureStarted(): Promise<void> {
    return (this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined
    }))
  }

  private async startAndWaitForPort(): Promise<void> {
    const container = this.ctx.container!
    const authority = this.authorityFor(this.handle ?? null)
    const timeoutMs = this.inactivityTimeoutMs()

    if (!container.running) {
      const uid = this.userId
      if (!this.env.S2_SERVICE_SECRET || !uid) throw new Error('The container identity is not configured.')
      this.containerGen++
      this.ready = false
      this.cookies.clear()
      this.containerInstanceId = crypto.randomUUID()
      void this.ctx.storage.put('containerInstanceId', this.containerInstanceId).catch(() => {})
      const token = await mintServiceToken(uid, this.env.S2_SERVICE_SECRET, { containerId: this.containerInstanceId })
      await container.interceptOutboundHttp(
        'dsh.internal',
        (this.ctx.exports as unknown as { InternalAPI(options: { props: { owner: string; containerId: string } }): Fetcher }).InternalAPI({
          props: { owner: uid, containerId: this.containerInstanceId },
        }),
      )
      container.start({
        image: container.images.dsh,
        instance: this.instanceTier(),
        enableInternet: true,
        env: {
          DSH_S2_ENDPOINT: 'http://dsh.internal',
          ...(this.env.DSH_CONTAINER_BIND_HOST ? { DSH_BIND_HOST: this.env.DSH_CONTAINER_BIND_HOST } : {}),
          ...(authority !== FALLBACK_AUTHORITY ? { DSH_PUBLIC_URL: `https://${authority}` } : {}),
          DSH_TRUSTED_HOST: authority,
          DSH_S2_RESTORE: '1',
          DSH_S2_WORKSPACE: '/workspace',
          DSH_S2_TOKEN: token,
        },
      })
      this.startedAt = Date.now()
      this.watchContainer()
    }

    await container.setInactivityTimeout(timeoutMs)
    const port = this.portFor(container, authority)
    for (let attempt = 0; attempt < 150; attempt++) {
      if (this.containerExited) {
        throw new Error('container exited before becoming ready')
      }
      try {
        const res = await port.fetch('http://container/', { signal: AbortSignal.timeout(1000) })
        await res.body?.cancel()
        if (res.ok || res.status === 401) {
          this.ready = true
          return
        }
      } catch {
        // Not listening yet.
      }
      const backoff = attempt < 6 ? 50 : attempt < 16 ? 100 : 200
      await scheduler.wait(backoff)
    }
    this.ready = false
    await container.destroy().catch(() => {})
    throw new Error(`container did not become ready on port ${PORT}`)
  }
}
