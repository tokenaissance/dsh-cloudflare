/**
 * One container per user, using the Durable Object Container API
 * (`ctx.container`). Starts `dsh --profile web` on first request, keeps it
 * warm while active, and forwards HTTP + WebSocket upgrades straight to the
 * container port.
 */
import { DurableObject } from 'cloudflare:workers'
import { scheduler } from 'node:timers/promises'
import type { Env } from './env'

const PORT = 8080
const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000

export class WorkspaceDO extends DurableObject<Env> {
  private starting: Promise<void> | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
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
      container.start({
        image: container.images.dsh,
        instance: 'lite',
        // Tools reach the control plane through the Worker egress handler only.
        enableInternet: false,
        env: {
          DSH_S2_ENDPOINT: `https://api.${this.env.BASE_DOMAIN}`,
          // TODO(W1): mint a per-container service token and pass it here.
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
