/**
 * `ctx.storage` backend over Durable Object KV. Registers as the `do` backend.
 * @module @tokenaissance/dsh-storage-do
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { StorageBackend } from '@deepseek-ai/dsh-storage'
import { S2Client } from '@tokenaissance/dsh-s2-core'

export interface Config { endpoint: string; token?: string }
export const name = 'storage-do'
export const Config: z<Config> = z.object({ endpoint: z.string().required(), token: z.string() })

/** Backend implementing the storage hub's KV facet against DO KV. */
class DoStorageBackend implements StorageBackend {
  constructor(private readonly client: S2Client) {}
  readonly kv = {
    open: async (_descriptor: unknown): Promise<never> => {
      // TODO: DO KV unit handle (open/get/set/delete/close); see dsh-storage KV facet.
      throw new Error('TODO: DoStorageBackend.kv.open')
    },
  }
  async close(): Promise<void> {
    // TODO: wait for in-flight units.
  }
}

export function apply(ctx: Context, config: Config): void {
  const backend = new DoStorageBackend(new S2Client(config))
  ctx.effect(() => {
    const unregister = ctx.storage.backend.register('do', backend)
    return async () => { unregister(); await backend.close() }
  })
}
