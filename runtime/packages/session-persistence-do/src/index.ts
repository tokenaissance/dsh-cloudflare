/** Session persistence through the Worker API. */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import type {
  SessionAccess, SessionDeletionReservation, SessionHandle, SessionHandleAppendOptions,
  SessionHandleFlushOptions, SessionHandleReadOptions, SessionHandleReadResult,
  SessionPersistenceCapabilities, SessionPersistenceCreateOptions, SessionPersistenceListOptions,
  SessionPersistenceOpenOptions, SessionPersistenceSnapshot, SessionPersistenceStatOptions,
} from '@deepseek-ai/dsh-session-persistence'
import {
  SessionPersistence, SessionPersistenceRevision, SessionAlreadyExistsError,
  SessionAlreadyOwnedError, SessionHandleClosedError, SessionOwnershipLostError,
  SessionPersistenceNotFoundError, SessionReadOnlyError, assertContiguous,
  assertStoredId, assertVersion, materializeAppendBatch, materializeCreateHeader,
  validateStoredEvents,
} from '@deepseek-ai/dsh-session-persistence'
import type { SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { S2Client, S2Error, type SessionRecord } from '@tokenaissance/dsh-s2-core'

export interface Config { endpoint: string; token?: string; flushWindowMs?: number }
export const name = 'session-persistence-do'
export const Config: z<Config> = z.object({ endpoint: z.string().required(), token: z.string(), flushWindowMs: z.natural().default(0) })
export function apply(ctx: Context, config: Config): void {
  ctx.plugin({ name: 'session-persistence-do-service', apply(pluginCtx: Context) { new DoSessionPersistence(pluginCtx, new S2Client(config)) } })
}

function snapshot(record: SessionRecord): SessionPersistenceSnapshot {
  const header = record.header as SessionHeader
  assertStoredId(record.id as SessionId, header)
  assertVersion(header)
  return { header, revision: SessionPersistenceRevision(record.revision), eventCount: record.nextSeq }
}

class DoSessionHandle implements SessionHandle {
  readonly id: SessionId
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  private closed = false
  private lost = false
  private sequence = Promise.resolve()
  private timer?: ReturnType<typeof setInterval>
  private nextSeq: number

  constructor(
    private readonly client: S2Client,
    readonly access: SessionAccess,
    record: SessionRecord,
    private readonly owner: string | undefined,
    private readonly epoch: number | undefined,
    private readonly onClose: () => void,
  ) {
    this.id = record.id as SessionId
    this.header = snapshot(record).header
    this.inheritedEventCount = record.inheritedEventCount as SessionLogOffset
    this.nextSeq = record.nextSeq
    if (owner && epoch !== undefined) {
      this.timer = setInterval(() => { void this.renew() }, 8_000)
      ;(this.timer as unknown as { unref?: () => void }).unref?.()
    }
  }

  private check(operation: string, write = false): void {
    if (this.closed) throw new SessionHandleClosedError(this.id, operation)
    if (write && this.access !== 'write') throw new SessionReadOnlyError(this.id, operation)
    if (write && this.lost) throw new SessionOwnershipLostError(this.id)
  }
  private async renew(): Promise<void> {
    if (this.closed || this.lost || !this.owner || this.epoch === undefined) return
    try {
      const lease = await this.client.acquireLease(this.id, this.owner)
      if (lease.epoch !== this.epoch) this.lost = true
    } catch { this.lost = true }
  }
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.sequence.then(work)
    this.sequence = result.then(() => undefined, () => undefined)
    return result
  }
  async read(offset = 0, length?: number, options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    this.check('read')
    options?.signal?.throwIfAborted()
    if (!Number.isSafeInteger(offset) || offset < 0 || (length !== undefined && (!Number.isSafeInteger(length) || length < 0))) throw new RangeError('Invalid read range.')
    const records: SessionEvent[] = []
    let cursor = offset
    while (length === undefined || records.length < length) {
      const limit = Math.min(2000, length === undefined ? 2000 : length - records.length)
      if (limit === 0) break
      const page = await this.client.readEvents(this.id, cursor, limit, options?.signal)
      for (const item of page.events) {
        if (item.seq !== cursor++) throw new Error('The session event sequence is invalid.')
        records.push(item.event as SessionEvent)
      }
      if (page.events.length < limit) break
    }
    return { eventState: 'shared-frozen', events: validateStoredEvents(this.header, records) }
  }
  async append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void> {
    this.check('append', true)
    const batch = materializeAppendBatch(events)
    return this.enqueue(async () => {
      this.check('append', true)
      options?.signal?.throwIfAborted()
      assertContiguous(this.id, batch, this.nextSeq)
      try {
        const result = await this.client.appendEvents(this.id, batch, this.nextSeq, this.owner!, this.epoch!, options?.signal)
        this.nextSeq = result.nextSeq
      } catch (error) {
        this.lost = true
        if (error instanceof S2Error && error.status === 409) throw new SessionOwnershipLostError(this.id)
        throw error
      }
    })
  }
  async flush(options?: SessionHandleFlushOptions): Promise<void> {
    this.check('flush', true)
    return this.enqueue(async () => {
      this.check('flush', true)
      options?.signal?.throwIfAborted()
      try { await this.client.flushSession(this.id, this.owner!, this.epoch!, options?.signal) }
      catch (error) { this.lost = true; if (error instanceof S2Error && error.status === 409) throw new SessionOwnershipLostError(this.id); throw error }
    })
  }
  async close(): Promise<void> {
    if (this.closed) return
    await this.sequence
    if (this.closed) return
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    try {
      if (this.owner && this.epoch !== undefined && !this.lost) {
        await this.client.flushSession(this.id, this.owner, this.epoch)
        await this.client.releaseLease(this.id, this.owner, this.epoch)
      }
    }
    finally { this.onClose() }
  }
  async [Symbol.asyncDispose](): Promise<void> { await this.close() }
}

class DoSessionPersistence extends SessionPersistence {
  private readonly writers = new Set<DoSessionHandle>()
  constructor(ctx: Context, private readonly client: S2Client) { super(ctx) }
  capabilities(): SessionPersistenceCapabilities { return { delete: false } }
  async reserveDeletion(_id: SessionId): Promise<SessionDeletionReservation> {
    throw new HarnessError('Session deletion is not supported.', 'SESSION_DELETE_UNSUPPORTED')
  }
  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    if (options?.parentSource || options?.inheritedEventCount || header.isSeeded) throw new Error('Session forks are not supported.')
    const detached = materializeCreateHeader(header)
    assertVersion(detached)
    try { await this.client.createSession(detached.id, detached, detached.version, 0, options?.signal) }
    catch (error) { if (error instanceof S2Error && error.status === 409) throw new SessionAlreadyExistsError(detached.id); throw error }
    return this.open(detached.id, 'write', options)
  }
  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    const record = await this.client.statSession(id, options?.signal)
    if (!record) throw new SessionPersistenceNotFoundError(id)
    snapshot(record)
    let owner: string | undefined
    let epoch: number | undefined
    if (access === 'write') {
      owner = crypto.randomUUID()
      try {
        const lease = await this.client.acquireLease(id, owner, options?.signal)
        epoch = lease.epoch
        record.nextSeq = lease.nextSeq
      } catch (error) { if (error instanceof S2Error && error.status === 409) throw new SessionAlreadyOwnedError(id); throw error }
    }
    let handle: DoSessionHandle
    handle = new DoSessionHandle(this.client, access, record, owner, epoch, () => this.writers.delete(handle))
    if (access === 'write') this.writers.add(handle)
    return handle
  }
  async flush(): Promise<void> {
    const results = await Promise.allSettled([...this.writers].map(handle => handle.flush()))
    const failures = results.filter(result => result.status === 'rejected').map(result => (result as PromiseRejectedResult).reason)
    if (failures.length) throw new AggregateError(failures, 'Session flush failed.')
  }
  async stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined> {
    const record = await this.client.statSession(id, options?.signal)
    return record ? snapshot(record) : undefined
  }
  async list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    const result = await this.client.listSessions(options?.signal)
    return result.sessions.map(snapshot)
  }
}
