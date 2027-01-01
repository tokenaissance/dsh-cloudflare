/**
 * `ctx.credentials` provider over strongly consistent SessionDO SQLite.
 *
 * Uses DO SQLite (not eventually-consistent Cloudflare KV) so `resolve()` sees
 * writes immediately and `modifyRecord()` performs linearizable optimistic CAS
 * read-modify-write across concurrent processes (e.g., OAuth refreshes and
 * `client-connection/browser-session` HMAC key initialization).
 * @module @tokenaissance/dsh-credentials-kv
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  CredentialProvider,
  credentialKeyId,
  credentialKeyScope,
  parseCredentialKey,
  type CredentialInfo,
  type CredentialKey,
  type CredentialRecord,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialRef,
  type ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { S2Client, S2Error } from '@tokenaissance/dsh-s2-core'

const MAX_CAS_RETRIES = 8

export interface Config {
  endpoint: string
  token?: string
}

export const name = 'credentials-kv'

function maskSecret(value: string): string {
  if (value.length <= 6) return '***'
  return `${value.slice(0, 2)}...${value.slice(-2)}`
}

export class KvCredentialProvider extends CredentialProvider {
  constructor(ctx: Context, private readonly client: S2Client) {
    super(ctx)
  }

  async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    const stored = await this.client.getCredential(ref)
    if (stored !== undefined && stored.length > 0) {
      return { value: stored, source: 'do' }
    }
    const envEntry = launchEnvironmentOf(this.ctx).get(ref)
    if (envEntry && envEntry.value.length > 0) {
      return { value: envEntry.value, source: envEntry.source }
    }
    return undefined
  }

  async describe(ref: CredentialRef): Promise<CredentialInfo> {
    const stored = await this.client.getCredential(ref)
    if (stored !== undefined && stored.length > 0) {
      return { configured: true, source: 'do', writable: true, masked: maskSecret(stored) }
    }
    const envEntry = launchEnvironmentOf(this.ctx).get(ref)
    if (envEntry && envEntry.value.length > 0) {
      return { configured: true, source: envEntry.source, writable: true }
    }
    return { configured: false, writable: true }
  }

  async set(ref: CredentialRef, value: string): Promise<void> {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`Credential value for "${ref}" must be non-empty; use unset() to remove it.`)
    }
    await this.client.setCredential(ref, value)
    this.notifyUpdated(ref)
  }

  async unset(ref: CredentialRef): Promise<void> {
    await this.client.deleteCredential(ref)
    this.notifyUpdated(ref)
  }

  async readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
    const entry = await this.client.getCredentialRecord(credentialKeyScope(key), credentialKeyId(key))
    return entry ? (entry.record as CredentialRecord) : undefined
  }

  async describeRecord(key: CredentialKey): Promise<CredentialRecordInfo> {
    const entry = await this.client.getCredentialRecord(credentialKeyScope(key), credentialKeyId(key))
    if (!entry) return { configured: false, writable: true }
    return {
      configured: true,
      kind: entry.kind as CredentialRecord['kind'],
      writable: true,
    }
  }

  async listRecords(): Promise<readonly CredentialRecordEntry[]> {
    const rows = await this.client.listCredentialRecords()
    return rows.map((row) => ({
      key: parseCredentialKey(row.key),
      kind: row.kind as CredentialRecord['kind'],
    }))
  }

  async modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    const scope = credentialKeyScope(key)
    const id = credentialKeyId(key)
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      const existing = await this.client.getCredentialRecord(scope, id)
      const current = existing ? (existing.record as CredentialRecord) : undefined
      const expectedVersion = existing?.version ?? 0
      const replacement = await mutate(current)
      if (replacement === undefined) {
        return current
      }
      try {
        await this.client.putCredentialRecord(scope, id, replacement, expectedVersion)
        this.notifyRecordUpdated(key)
        return replacement
      } catch (err) {
        if (err instanceof S2Error && err.status === 409 && err.errorCode === 'version-conflict') {
          continue
        }
        throw err
      }
    }
    throw new Error(`Credential record "${key}" conflicted after ${MAX_CAS_RETRIES} CAS attempts.`)
  }

  async deleteRecord(key: CredentialKey): Promise<void> {
    await this.client.deleteCredentialRecord(credentialKeyScope(key), credentialKeyId(key))
    this.notifyRecordUpdated(key)
  }
}

export function apply(ctx: Context, config: Config): void {
  if (!config?.endpoint) throw new Error('credentials-kv requires config.endpoint')
  new KvCredentialProvider(ctx, new S2Client(config))
}

export default KvCredentialProvider
