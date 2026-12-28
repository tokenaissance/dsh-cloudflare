/** Bindings and vars shared by the Worker and the container-backed WorkspaceDO. */
export interface Env {
  SESSION: DurableObjectNamespace
  WORKSPACE: DurableObjectNamespace
  BLOBS: R2Bucket
  CREDENTIALS: KVNamespace
  BASE_DOMAIN: string
  OWNER_EMAIL: string
  WORKSPACE_HANDLE: string
  ALLOW_INSECURE_DEV?: string
  DSH_CONTAINER_BIND_HOST?: string
  /** Cloudflare Access team domain, e.g. "team.cloudflareaccess.com". */
  ACCESS_TEAM?: string
  /** Access application audience (AUD) tag. */
  ACCESS_AUD?: string
  /** HMAC secret for per-container service tokens (wrangler secret). */
  S2_SERVICE_SECRET?: string
}
