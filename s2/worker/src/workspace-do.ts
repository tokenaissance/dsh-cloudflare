/**
 * One container per user, using the Durable Object Container API
 * (`ctx.container`). Starts `dsh --profile web` on first request, mints the
 * provider service token for it, and forwards HTTP + WebSocket upgrades.
 */
import { DurableObject } from 'cloudflare:workers'
import { scheduler } from 'node:timers/promises'
import type { Env } from './env'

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

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
  }

  private get handle(): string {
    return this.ctx.id.name?.replace(/^ws:/, '') ?? ''
  }

  async fetch(request: Request): Promise<Response> {
    this.starting ??= this.startAndWaitForPort().finally(() => { this.starting = undefined })
    await this.starting
    const url = new URL(request.url)
    url.protocol = 'http:'
    url.host = 'container'
    const forwarded = new Request(url, request)
    forwarded.headers.delete('host')
    return this.ctx.container!.getTcpPort(PORT).fetch(forwarded)
  }

  private async startAndWaitForPort(): Promise<void> {
    const container = this.ctx.container!
    if (!container.running) {
      const token = this.env.S2_SERVICE_SECRET
        ? await mintServiceToken(this.handle, this.env.S2_SERVICE_SECRET)
        : undefined
      container.start({
        image: container.images.dsh,
        instance: 'lite',
        // Tools reach the control plane through the Worker egress handler only.
        enableInternet: false,
        env: {
          DSH_S2_ENDPOINT: `https://api.${this.env.BASE_DOMAIN}`,
          // Restore workspace + read-only profile before dsh starts, and keep
          // the agent's working tree inside /workspace.
          DSH_S2_RESTORE: '1',
          DSH_S2_WORKSPACE: '/workspace',
          ...(token ? { DSH_S2_TOKEN: token } : {}),
        },
      })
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
