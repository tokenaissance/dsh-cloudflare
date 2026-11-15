/**
 * One container per user, using the Durable Object Container API
 * (`ctx.container`). Starts `dsh --profile web` on first request, mints the
 * provider service token for it, exchanges the container's launch token for the
 * DSH browser-session cookie, and forwards HTTP + WebSocket upgrades with that
 * cookie — and nothing else — attached.
 */
import { DurableObject } from 'cloudflare:workers'
import { scheduler } from 'node:timers/promises'
import type { Env } from './env'
import { fetchDshCookie } from './session-cookie'

const PORT = 8080
const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000

/** v1.<b64url(user)>.<b64url(HMAC-SHA256(user))>; the Worker verifies it. */
async function mintServiceToken(user: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(user)))
  const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
  return `v1.${b64(new TextEncoder().encode(user))}.${b64(mac)}`
}

export class WorkspaceDO extends DurableObject<Env> {
  private starting: Promise<void> | undefined
  /** `name=value` of the DSH cookie minted for `authority=container`. Memory only. */
  private dshCookie?: string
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

  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container!
    const handle = request.headers.get('x-dsh-handle')
    if (handle) this.handle = handle
    if (!container.running) {
      // A stopped container is a new `dsh web` process with a new launch token.
      this.dshCookie = undefined
      this.startedAt = undefined
    }
    await this.ensureStarted()
    if (!this.dshCookie) await this.exchangeCookie(container)
    return this.forwardWithAuth(request, container)
  }

  /** Forward with the DSH cookie, recovering once from a stale cookie. */
  private async forwardWithAuth(request: Request, container: Container): Promise<Response> {
    let response = await this.forward(request, container)
    if (response.status !== 401 || !this.dshCookie) return response
    await this.discard(response)
    this.dshCookie = undefined
    await this.exchangeCookie(container)
    if (this.dshCookie) {
      response = await this.forward(request, container)
      if (response.status !== 401) return response
      await this.discard(response)
    }
    this.dshCookie = undefined
    this.startedAt = undefined
    await container.destroy().catch(() => {})
    await this.ensureStarted()
    if (!this.dshCookie) await this.exchangeCookie(container)
    return this.forward(request, container)
  }

  private forward(request: Request, container: Container): Promise<Response> {
    const attempt = request.body === null ? request : request.clone()
    const url = new URL(attempt.url)
    url.protocol = 'http:'
    // The container sees `authority=container` on every hop, which is the
    // authority the DSH cookie was minted for (and named after).
    url.host = 'container'
    const forwarded = new Request(url, attempt)
    forwarded.headers.delete('host')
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

  private async exchangeCookie(container: Container): Promise<void> {
    const port = container.getTcpPort(PORT)
    try {
      const cookie = await fetchDshCookie((argv) => container.exec(argv), port)
      this.dshCookie = cookie ?? undefined
      if (!cookie) console.warn('dsh auth: launch-token exchange returned no cookie; requests will 401 until the next attempt')
    } catch (error) {
      this.dshCookie = undefined
      const message = (error instanceof Error ? error.message : String(error)).replace(/token=[^\s&"']+/g, 'token=***')
      console.warn('dsh auth: launch-token exchange failed:', message)
    }
  }

  private ensureStarted(): Promise<void> {
    return (this.starting ??= this.startAndWaitForPort().finally(() => { this.starting = undefined }))
  }

  private async startAndWaitForPort(): Promise<void> {
    const container = this.ctx.container!
    if (!container.running) {
      const token = this.env.S2_SERVICE_SECRET ? await mintServiceToken(this.userId, this.env.S2_SERVICE_SECRET) : undefined
      container.start({
        image: container.images.dsh,
        instance: 'lite',
        // Tools reach the control plane through the Worker egress handler only.
        enableInternet: false,
        env: {
          DSH_S2_ENDPOINT: `https://api.${this.env.BASE_DOMAIN}`,
          ...(this.handle && this.env.BASE_DOMAIN ? { DSH_PUBLIC_URL: `https://${this.handle}.${this.env.BASE_DOMAIN}` } : {}),
          // The DO proxies with `Host: container`, so that is the authority
          // `dsh web` must trust for its /api browser-trust fence.
          DSH_TRUSTED_HOST: 'container',
          // Restore workspace + read-only profile before dsh starts.
          DSH_S2_RESTORE: '1',
          DSH_S2_WORKSPACE: '/workspace',
          ...(token ? { DSH_S2_TOKEN: token } : {}),
        },
      })
      this.startedAt = Date.now()
    }
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS)
    const port = container.getTcpPort(PORT)
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        // DSH web has no dedicated /health route; the SPA fallback at / is the readiness signal.
        const res = await port.fetch('http://container/', { signal: AbortSignal.timeout(1000) })
        await res.body?.cancel()
        if (res.ok) return
      } catch {
        // not listening yet
      }
      await scheduler.wait(200)
    }
    throw new Error(`container did not become ready on port ${PORT}`)
  }
}
