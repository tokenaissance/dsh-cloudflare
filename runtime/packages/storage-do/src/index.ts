/**
 * `ctx.storage` backend over strongly consistent SessionDO SQLite (`do` backend).
 * Implements the exact DSH 0.4.0-rc.1 `StorageBackend` / `KvFacet` / `KvUnit` contract.
 * @module @tokenaissance/dsh-storage-do
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { StorageError, UNIT_NAME_RE, type KvUnit, type KvUnitDescriptor, type StorageBackend } from '@deepseek-ai/dsh-storage'
import { S2Client, S2Error } from '@tokenaissance/dsh-s2-core'

const PER_RECORD_KEY_RE = /^[a-zA-Z0-9_-]+$/

export interface Config {
  endpoint: string
  token?: string
}

export const name = 'storage-do'
export const Config: z<Config> = z.object({
  endpoint: z.string().required(),
  token: z.string(),
})

function ensureSafePerRecordKey(key: string): void {
  if (!PER_RECORD_KEY_RE.test(key)) {
    throw new StorageError('malformed-medium', `Unsafe per-record storage key: "${key}"`)
  }
}

class DoKvUnit implements KvUnit {
  private closed = false
  private readonly inFlight = new Set<Promise<unknown>>()

  constructor(
    private readonly client: S2Client,
    private readonly descriptor: KvUnitDescriptor,
    private readonly onClose: () => void,
  ) {}

  private assertOpen(): void {
    if (this.closed) {
      throw new StorageError('closed', `Storage unit "${this.descriptor.name}" is closed.`)
    }
  }

  private assertTable(table: string): void {
    if (!this.descriptor.tables.includes(table)) {
      throw new StorageError('malformed-medium', `Unknown table "${table}" in unit "${this.descriptor.name}".`)
    }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work)
    return work.finally(() => { this.inFlight.delete(work) })
  }

  async loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }> {
    this.assertOpen()
    return this.track((async () => {
      try {
        const snap = await this.client.loadStorageUnit(
          this.descriptor.name,
          this.descriptor.version,
          this.descriptor.compatibleVersions,
        )
        const tables: Record<string, Record<string, unknown>> = {}
        for (const t of this.descriptor.tables) {
          tables[t] = snap.tables[t] ? { ...snap.tables[t] } : {}
        }
        return {
          tables,
          global: this.descriptor.hasGlobal ? (snap.global ?? null) : null,
        }
      } catch (err) {
        if (err instanceof S2Error && err.status === 409 && err.errorCode === 'version-mismatch') {
          throw new StorageError('version-mismatch', `Storage unit "${this.descriptor.name}" version mismatch.`, { cause: err })
        }
        throw err
      }
    })())
  }

  async putRecord(table: string, key: string, value: unknown): Promise<void> {
    this.assertOpen()
    this.assertTable(table)
    if (this.descriptor.layout === 'per-record') ensureSafePerRecordKey(key)
    return this.track(this.client.putStorageRecord(this.descriptor.name, table, key, value, this.descriptor.version))
  }

  async deleteRecord(table: string, key: string): Promise<void> {
    this.assertOpen()
    this.assertTable(table)
    if (this.descriptor.layout === 'per-record') ensureSafePerRecordKey(key)
    return this.track(this.client.deleteStorageRecord(this.descriptor.name, table, key, this.descriptor.version))
  }

  async deleteRecords(table: string, keys: readonly string[]): Promise<void> {
    this.assertOpen()
    this.assertTable(table)
    if (keys.length === 0) return
    if (this.descriptor.layout === 'per-record') {
      for (const k of keys) ensureSafePerRecordKey(k)
    }
    return this.track(this.client.deleteStorageRecords(this.descriptor.name, table, keys, this.descriptor.version))
  }

  async setGlobal(value: unknown): Promise<void> {
    this.assertOpen()
    if (!this.descriptor.hasGlobal) {
      throw new StorageError('malformed-medium', `Storage unit "${this.descriptor.name}" does not declare a global slot.`)
    }
    return this.track(this.client.setStorageGlobal(this.descriptor.name, value, this.descriptor.version))
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try {
      await Promise.allSettled([...this.inFlight])
    } finally {
      this.onClose()
    }
  }
}

export class DoStorageBackend implements StorageBackend {
  private readonly openUnits = new Map<string, DoKvUnit>()
  private closed = false

  constructor(private readonly client: S2Client) {}

  readonly kv = {
    open: async (descriptor: KvUnitDescriptor): Promise<KvUnit> => {
      if (this.closed) throw new StorageError('closed', 'Storage backend is closed.')
      if (!UNIT_NAME_RE.test(descriptor.name)) {
        throw new StorageError('malformed-medium', `Invalid storage unit name: "${descriptor.name}"`)
      }
      for (const table of descriptor.tables) {
        if (!UNIT_NAME_RE.test(table)) {
          throw new StorageError('malformed-medium', `Invalid table name: "${table}"`)
        }
      }
      if (!Number.isSafeInteger(descriptor.version) || descriptor.version < 0) {
        throw new StorageError('malformed-medium', `Invalid unit version: ${descriptor.version}`)
      }
      if (this.openUnits.has(descriptor.name)) {
        throw new StorageError('malformed-medium', `Storage unit "${descriptor.name}" is already open.`)
      }
      // Probe version eagerly so version-mismatch rejects at open() time per contract.
      try {
        await this.client.loadStorageUnit(descriptor.name, descriptor.version, descriptor.compatibleVersions)
      } catch (err) {
        if (err instanceof S2Error && err.status === 409 && err.errorCode === 'version-mismatch') {
          throw new StorageError('version-mismatch', `Storage unit "${descriptor.name}" version mismatch.`, { cause: err })
        }
        throw err
      }
      const unit = new DoKvUnit(this.client, descriptor, () => {
        if (this.openUnits.get(descriptor.name) === unit) this.openUnits.delete(descriptor.name)
      })
      this.openUnits.set(descriptor.name, unit)
      return unit
    },
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await Promise.allSettled([...this.openUnits.values()].map((u) => u.close()))
  }
}

export function apply(ctx: Context, config: Config): void {
  const backend = new DoStorageBackend(new S2Client(config))
  ctx.effect(() => {
    const unregister = ctx.storage.backend.register('do', backend)
    return async () => {
      unregister()
      await backend.close()
    }
  })
}
