/**
 * One container per user. Routes HTTP + WebSocket upgrades straight to the
 * container's `dsh --profile web` port; `Container` keeps it warm while the
 * DO is active and stops it after idle (sleepAfter).
 */
import { Container } from '@cloudflare/containers'

export class WorkspaceDO extends Container {
  /** dsh web listens here inside the container. */
  defaultPort = 8080
  /** Idle before the container stops; keep <= the billing/recovery budget. */
  sleepAfter = '15m'
  /** Model egress must go through the Worker; keep container internet off. */
  enableInternet = false

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never)
  }

  async fetch(request: Request): Promise<Response> {
    // TODO(W1): verify the DSH launch token / mint the browser cookie here.
    // TODO(W2): on start, restore $DSH_HOME from R2 and inject DSH_S2_ENDPOINT.
    return super.fetch(request)
  }
}
