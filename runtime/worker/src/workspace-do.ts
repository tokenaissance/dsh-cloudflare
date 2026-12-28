/**
 * One container per user, using the Durable Object Container API
 * (`ctx.container`). Starts `dsh --profile web` on first request, mints the
 * provider service token for it, exchanges the container's launch token for the
 * DSH browser-session cookie, and forwards HTTP + WebSocket upgrades with that
 * cookie — and nothing else — attached.
 *
 * The host in the URL handed to `getTcpPort().fetch()` is not a routing
 * address (the dial always reaches the container's private port); it is the
 * `Host` header dsh sees. The DO therefore chooses the authority explicitly:
 * the tenant host `<handle>.<BASE_DOMAIN>` when the request carries
 * `x-dsh-handle`, and `container` for a direct DO call. The launch-token
 * exchange uses the *same* authority (see `portFor()`), because the DSH cookie
 * name is `sha256(authority)` and its signed payload is bound to it.
 *
 * Usage accounting (container seconds → `container_sessions` / `usage_period`)
 * is intentionally absent here: the standalone Worker has no D1 binding. The
 * SaaS app's copy of this class (`dsh-cloudflare-saas`, `app/src/core/
 * dsh-runtime/workspace-do.ts`) keeps the same proxy logic and adds the D1
 * metering.
 */
import { DurableObject } from 'cloudflare:workers'
import { scheduler } from 'node:timers/promises'
import type { Env } from './env'
import { fetchDshCookie } from './session-cookie'

const PORT = 8080
const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000
/** Authority used when the request has no handle (DO called directly). */
const FALLBACK_AUTHORITY = 'container'

/** v1.<b64url(user)>.<b64url(HMAC-SHA256(user))>; the Worker verifies it. */
async function mintServiceToken(user: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(user)))
  const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
  return `v1.${b64(new TextEncoder().encode(user))}.${b64(mac)}`
}

/** A log-safe error message: anything that looks like a launch token is redacted. */
function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/token=[^\s&"']+/g, 'token=***')
}

export class WorkspaceDO extends DurableObject<Env> {
  private starting: Promise<void> | undefined
  /**
   * `name=value` of the DSH browser-session cookie, minted inside the container
   * for `authority` (see `cookieAuthority`). Memory only, by design: the launch
   * token dies with the container process, so a persisted cookie would only be
   * a stale credential.
   */
  private dshCookie?: string
  /** Authority the cached cookie was minted for (`container` or the tenant host). */
  private cookieAuthority?: string
  /** When this DO started the current container (usage accounting). */
  private startedAt?: number
  /** Handle of the last tenant request; used for `--public-url` at start. */
  private handle?: string

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
  }

  /** `ws:<user_id>` (decision A5: the id is the user, never the handle). */
  private get userId(): string {
    return this.ctx.id.name?.replace(/^ws:/, '') ?? ''
  }

  /**
   * The authority the container must see on the wire.
   *
   * With a handle this is the real tenant host, so dsh's `/api` same-authority
   * fence compares the browser's `Origin` to the forwarded `Host` and passes,
   * and the cookie is named/signed for the host the browser actually uses.
   * Without one (a direct DO call) it stays `container`, the pre-handle
   * behaviour.
   */
  private authorityFor(handle: string | null): string {
    const base = this.env.BASE_DOMAIN?.toLowerCase()
    return handle && base ? `${handle.toLowerCase()}.${base}` : FALLBACK_AUTHORITY
  }

  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container!
    const handle = request.headers.get('x-dsh-handle')
    if (handle) this.handle = handle
    const authority = this.authorityFor(handle)
    // A cookie minted for another authority has the wrong name and the wrong
    // signed audience, so it can only produce a 401: drop it and re-mint.
    if (this.cookieAuthority !== authority) {
      this.dshCookie = undefined
      this.cookieAuthority = authority
    }
    if (!container.running) {
      // A stopped container is a new `dsh web` process with a new launch token,
      // so any cookie this DO still holds is dead. (No D1 here: the SaaS app's
      // copy closes its usage row at this point.)
      this.dshCookie = undefined
      this.startedAt = undefined
    }
    await this.ensureStarted()
    if (!this.dshCookie) await this.exchangeCookie(container, authority)
    return this.forwardWithAuth(request, container, authority)
  }

  /** Forward with the DSH cookie, recovering once from a stale cookie. */
  private async forwardWithAuth(
    request: Request,
    container: Container,
    authority: string,
  ): Promise<Response> {
    let response = await this.forward(request, container, authority)
    if (response.status !== 401 || !this.dshCookie) return response
    await this.discard(response)
    this.dshCookie = undefined
    await this.exchangeCookie(container, authority)
    if (this.dshCookie) {
      response = await this.forward(request, container, authority)
      if (response.status !== 401) return response
      await this.discard(response)
    }
    this.dshCookie = undefined
    this.startedAt = undefined
    await container.destroy().catch(() => {})
    await this.ensureStarted()
    if (!this.dshCookie) await this.exchangeCookie(container, authority)
    return this.forward(request, container, authority)
  }

  private forward(
    request: Request,
    container: Container,
    authority: string,
  ): Promise<Response> {
    const attempt = request.body === null ? request : request.clone()
    const url = new URL(attempt.url)
    url.protocol = 'http:'
    // dsh's /api browser-trust fence compares the browser's `Origin` with the
    // forwarded `Host`, and the DSH cookie is named/signed for that authority:
    // the tenant host must be the authority on this hop, not `container`.
    url.host = authority
    const forwarded = new Request(url, attempt)
    // Keep the browser's `Host` header when it already names this authority.
    // A non-tenant request carries a different host, so drop the inherited
    // header and let `url.host` (the fallback `container`) be the authority.
    if (forwarded.headers.get('host') !== authority) forwarded.headers.delete('host')
    // The container runs arbitrary agent code: the user's app session must
    // never cross into it. The only credential on this hop is the DSH cookie.
    forwarded.headers.delete('cookie')
    forwarded.headers.delete('x-dsh-handle')
    if (this.dshCookie) forwarded.headers.set('cookie', this.dshCookie)
    return container.getTcpPort(PORT).fetch(forwarded)
  }

  private async discard(response: Response): Promise<void> {
    try {
      await response.body?.cancel()
    } catch {
      // The retry does not depend on draining the rejected response.
    }
  }

  /**
   * Dial the container with `authority` as the HTTP host.
   *
   * `getTcpPort()` ignores the URL host for routing (it always reaches the
   * container's private port); the host only sets the `Host` header dsh reads.
   * `fetchDshCookie()` builds `http://container/?token=…`, so this adapter
   * rewrites that host to `authority`. Exchange and forwarding MUST agree:
   * the cookie name is `sha256(authority)` and the signed payload is bound to
   * that authority, so a mismatch mints a cookie the next request cannot use.
   */
  private portFor(
    container: Container,
    authority: string,
  ): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } {
    const port = container.getTcpPort(PORT)
    return {
      fetch(input, init) {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        )
        url.host = authority
        return port.fetch(url, init)
      },
    }
  }

  private async exchangeCookie(container: Container, authority: string): Promise<void> {
    const port = this.portFor(container, authority)
    this.dshCookie = undefined
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        const cookie = await fetchDshCookie((argv) => container.exec(argv), port)
        if (cookie) { this.dshCookie = cookie; return }
      } catch (error) {
        if (attempt === 24) console.warn('dsh auth: launch-token exchange failed:', errorMessage(error))
      }
      if (attempt < 24) await scheduler.wait(200)
    }
    console.warn('dsh auth: no session cookie')
  }

  private ensureStarted(): Promise<void> {
    return (this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined
    }))
  }

  private async startAndWaitForPort(): Promise<void> {
    const container = this.ctx.container!
    // The container gets the same authority the proxy will use. Without a
    // handle (direct DO call) this is `container`, the pre-handle behaviour.
    const authority = this.authorityFor(this.handle ?? null)
    if (!container.running) {
      if (!this.env.S2_SERVICE_SECRET || !this.userId) throw new Error('The container identity is not configured.')
      const token = await mintServiceToken(this.userId, this.env.S2_SERVICE_SECRET)
      await container.interceptOutboundHttp('dsh.internal', (this.ctx.exports as unknown as { InternalAPI(options: { props: { owner: string } }): Fetcher }).InternalAPI({ props: { owner: this.userId } }))
      container.start({
        image: container.images.dsh,
        instance: 'lite',
        // Keep the internal route intercepted and allow public network access.
        enableInternet: true,
        env: {
          DSH_S2_ENDPOINT: 'http://dsh.internal',
          ...(this.env.DSH_CONTAINER_BIND_HOST ? { DSH_BIND_HOST: this.env.DSH_CONTAINER_BIND_HOST } : {}),
          // `--public-url` only advertises absolute links (printed URL,
          // runtime context, DSH_WEB_URL); it grants no trust. The actual
          // browser-facing root is the same tenant authority the cookie is
          // minted for.
          ...(authority !== FALLBACK_AUTHORITY ? { DSH_PUBLIC_URL: `https://${authority}` } : {}),
          // The authority the browser uses. dsh's /api browser-trust fence
          // compares the browser's `Origin` against this, so it must be the
          // real tenant host, not `container`.
          DSH_TRUSTED_HOST: authority,
          // Restore workspace + read-only profile before dsh starts.
          DSH_S2_RESTORE: '1',
          DSH_S2_WORKSPACE: '/workspace',
          ...(token ? { DSH_S2_TOKEN: token } : {}),
        },
      })
      this.startedAt = Date.now()
    }
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS)
    const port = this.portFor(container, authority)
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        // DSH web has no dedicated /health route; the SPA fallback at / is the readiness signal.
        const res = await port.fetch('http://container/', { signal: AbortSignal.timeout(1000) })
        await res.body?.cancel()
        if (res.ok || res.status === 401) return
      } catch {
        // not listening yet
      }
      await scheduler.wait(200)
    }
    throw new Error(`container did not become ready on port ${PORT}`)
  }
}
