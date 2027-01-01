/** Bindings and vars shared by the Worker and the container-backed WorkspaceDO. */
import type { SessionDO } from './session-do'

export interface Env {
  SESSION: DurableObjectNamespace<SessionDO>
  WORKSPACE: DurableObjectNamespace
  BLOBS: R2Bucket
  CREDENTIALS: KVNamespace
  BASE_DOMAIN: string
  OWNER_EMAIL: string
  WORKSPACE_HANDLE: string
  ALLOW_INSECURE_DEV?: string
  DSH_CONTAINER_BIND_HOST?: string
  /** Optional container instance tier override ('lite' | 'basic' | 'standard-1'..'standard-4'). */
  DSH_CONTAINER_INSTANCE?: string
  /** Optional container inactivity timeout override in milliseconds (1..21600000). */
  DSH_INACTIVITY_TIMEOUT_MS?: string
  /** Optional deployment version string returned by /version. */
  APP_VERSION?: string
  /** Cloudflare Access team domain, e.g. "team.cloudflareaccess.com". */
  ACCESS_TEAM?: string
  /** Access application audience (AUD) tag. */
  ACCESS_AUD?: string
  /** Current HMAC secret for per-container service tokens (wrangler secret). */
  S2_SERVICE_SECRET?: string
  /** Previous HMAC secret accepted during zero-downtime key rotation. */
  S2_SERVICE_SECRET_PREVIOUS?: string
}
