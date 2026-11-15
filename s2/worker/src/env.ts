/** Bindings shared by the Worker and the container-backed WorkspaceDO. */
export interface Env {
  SESSION: DurableObjectNamespace
  WORKSPACE: DurableObjectNamespace
  BLOBS: R2Bucket
  CREDENTIALS: KVNamespace
  BASE_DOMAIN: string
}
