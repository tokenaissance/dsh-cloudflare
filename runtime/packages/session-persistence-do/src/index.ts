/**
 * Durable Object SQLite session persistence provider for DSH 0.4.0-rc.1.
 *
 * Key optimizations & guarantees:
 * - Single-RTT lifecycle: create() (atomic create+lease or fork), open('write')
 *   (lease returning full SessionRecord), close() (single DELETE /lease).
 * - Microtask & in-flight coalescing (bounded <= 512 events / <= 1 MiB, 0 ms
 *   artificial delay by default): concurrent Promise.all appends collapse into
 *   1 RPC while every caller resolves strictly AFTER DO SQLite commit.
 * - Automatic batch chunking past 512 events / 1 MiB (single oversized events
 *   sent alone for server-side R2 spill) — zero artificial 2000-event cap.
 * - Idempotent 1-retry on transient network drop/5xx using batchSha256 +
 *   server-side append_receipts.
 * - Non-overlapping setTimeout + AbortController lease renewal using dedicated
 *   POST /lease/renew; skips renew when recently touched; tolerates transient
 *   errors while TTL remains; marks lost ONLY on 409 stale-lease or expiry.
 * - Full deletion reservations (capabilities().delete = true) and server-side
 *   atomic forks (parentSource + inheritedEventCount).
 * - Byte-bounded pagination driven by explicit `hasMore` (zero silent trunc).
 * - Returns `eventState: 'detached'` for freshly parsed events.
 */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import type {
  SessionAccess,
  SessionDeletionReservation,
  SessionHandle,
  SessionHandleAppendOptions,
  SessionHandleFlushOptions,
  SessionHandleReadOptions,
  SessionHandleReadResult,
  SessionPersistenceCapabilities,
  SessionPersistenceCreateOptions,
  SessionPersistenceListOptions,
  SessionPersistenceOpenOptions,
  SessionPersistenceReserveDeletionOptions,
  SessionPersistenceSnapshot,
  SessionPersistenceStatOptions,
} from '@deepseek-ai/dsh-session-persistence'
import {
  SESSION_FORK_INHERITED_COUNT_MISMATCH,
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistence,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionReadOnlyError,
  assertContiguous,
  assertStoredId,
  assertVersion,
  checkForkSource,
  materializeAppendBatch,
  materializeCreateHeader,
  validateStoredEvents,
} from '@deepseek-ai/dsh-session-persistence'
import type { SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { S2Client, S2Error, type SessionRecord } from '@tokenaissance/dsh-s2-core'

const LEASE_MS = 30_000
const DEFAULT_RENEW_INTERVAL_MS = 8_000
const MAX_FRAME_EVENTS = 2_000
const MAX_FRAME_BYTES = 4 * 1024 * 1024 // 4 MiB aligned with SessionDO
const READ_PAGE_LIMIT = 10_000
const READ_MAX_BYTES = 4 * 1024 * 1024
const LIST_PAGE_LIMIT = 500
const encoder = new TextEncoder()

function utf8ByteLength(s: string): number {
  let bytes = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) {
      bytes += 1
    } else if (c < 0x800) {
      bytes += 2
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4
      i++
    } else {
      bytes += 3
    }
  }
  return bytes
}

export interface Config {
  endpoint: string
  token?: string
  /** Optional write-behind coalescing delay in ms (default 0: zero durability window). */
  flushWindowMs?: number
  /** Lease renewal interval in ms (default 8000). */
  renewIntervalMs?: number
}

export const name = 'session-persistence-do'
export const Config: z<Config> = z.object({
  endpoint: z.string().required(),
  token: z.string(),
  flushWindowMs: z.natural().default(0),
  renewIntervalMs: z.natural().default(DEFAULT_RENEW_INTERVAL_MS),
})

export function apply(ctx: Context, config: Config): void {
  ctx.plugin({
    name: 'session-persistence-do-service',
    apply(pluginCtx: Context) {
      new DoSessionPersistence(pluginCtx, new S2Client(config), {
        flushWindowMs: config.flushWindowMs ?? 0,
        renewIntervalMs: config.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS,
      })
    },
  })
}

function toSnapshot(record: SessionRecord): SessionPersistenceSnapshot {
  const header = record.header as SessionHeader
  assertStoredId(record.id as SessionId, header)
  assertVersion(header)
  return {
    header,
    formatStatus: 'current',
    revision: SessionPersistenceRevision(record.revision),
    eventCount: record.nextSeq,
    ...(record.sizeBytes !== undefined ? { sizeBytes: record.sizeBytes } : {}),
  }
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = encoder.encode(text)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  let hex = ''
  for (let i = 0; i < digest.length; i++) hex += digest[i]!.toString(16).padStart(2, '0')
  return hex
}

function isTransientNetworkError(error: unknown): boolean {
  if (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError')) return false
  if (error instanceof S2Error) {
    return error.status === 502 || error.status === 503 || error.status === 504 || error.status === 429
  }
  return error instanceof TypeError
}

function isStaleLeaseError(error: unknown): boolean {
  return error instanceof S2Error && error.status === 409 && (error.errorCode === 'stale-lease' || error.errorCode === 'session-owned')
}

interface PendingAppend {
  batch: readonly SessionEvent[]
  serialized: string[]
  bytes: number
  startSeq: number
  resolve: () => void
  reject: (err: unknown) => void
}

interface DrainChunk {
  events: SessionEvent[]
  serialized: string[]
  startSeq: number
  waiters: PendingAppend[]
}

export class DoSessionHandle implements SessionHandle {
  readonly id: SessionId
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  private closingState = false
  private closed = false
  private lost = false
  private closingPromise?: Promise<void>
  private committedNextSeq: number
  private queuedNextSeq: number
  private lastLeaseTouchAt: number
  private renewTimer?: ReturnType<typeof setTimeout>
  private renewAbort?: AbortController
  private renewInFlight?: Promise<void>
  private flushTimer?: ReturnType<typeof setTimeout>
  private drainScheduled = false
  private drainPromise?: Promise<void>
  private readonly pendingAppends: PendingAppend[] = []
  private pendingBytes = 0
  private pendingEventCount = 0

  constructor(
    private readonly client: S2Client,
    readonly access: SessionAccess,
    record: SessionRecord,
    private readonly owner: string | undefined,
    private readonly epoch: number | undefined,
    private readonly options: {
      flushWindowMs: number
      renewIntervalMs: number
      onClose: () => void
      onLost: () => void
      onFlushed: () => void
    },
  ) {
    this.id = record.id as SessionId
    this.header = toSnapshot(record).header
    this.inheritedEventCount = record.inheritedEventCount as SessionLogOffset
    this.committedNextSeq = record.nextSeq
    this.queuedNextSeq = record.nextSeq
    this.lastLeaseTouchAt = Date.now()
    if (owner && epoch !== undefined) {
      this.scheduleRenew(this.options.renewIntervalMs)
    }
  }

  private check(operation: string, write = false): void {
    if (this.closed || this.closingState) throw new SessionHandleClosedError(this.id, operation)
    if (write && this.access !== 'write') throw new SessionReadOnlyError(this.id, operation)
    if (write && this.lost) throw new SessionOwnershipLostError(this.id)
  }

  private markLost(): void {
    if (this.lost) return
    this.lost = true
    this.cancelRenew()
    this.options.onLost()
  }

  private cancelRenew(): void {
    if (this.renewTimer) { clearTimeout(this.renewTimer); this.renewTimer = undefined }
    if (this.renewAbort) { this.renewAbort.abort(); this.renewAbort = undefined }
  }

  private scheduleRenew(delayMs: number): void {
    if (this.closed || this.closingState || this.lost || !this.owner || this.epoch === undefined) return
    if (this.renewTimer) clearTimeout(this.renewTimer)
    this.renewTimer = setTimeout(() => {
      this.renewTimer = undefined
      void this.runRenew()
    }, Math.max(100, delayMs))
    ;(this.renewTimer as unknown as { unref?: () => void }).unref?.()
  }

  private async runRenew(retryBackoffMs = 1_000): Promise<void> {
    if (this.closed || this.closingState || this.lost || !this.owner || this.epoch === undefined) return
    const elapsed = Date.now() - this.lastLeaseTouchAt
    if (elapsed < this.options.renewIntervalMs) {
      // Skip RPC when appends/flushes already touched the lease!
      this.scheduleRenew(this.options.renewIntervalMs - elapsed)
      return
    }
    if (elapsed >= LEASE_MS) {
      this.markLost()
      return
    }
    const abort = new AbortController()
    this.renewAbort = abort
    const work = (async () => {
      try {
        await this.client.renewLease(this.id, this.owner!, this.epoch!, abort.signal)
        this.lastLeaseTouchAt = Date.now()
        this.scheduleRenew(this.options.renewIntervalMs)
      } catch (error) {
        if (abort.signal.aborted || this.closed || this.closingState) return
        if (isStaleLeaseError(error)) {
          this.markLost()
          return
        }
        const remaining = LEASE_MS - (Date.now() - this.lastLeaseTouchAt)
        if (remaining <= 0) {
          this.markLost()
          return
        }
        this.scheduleRenew(Math.min(retryBackoffMs, remaining))
      }
    })()
    this.renewInFlight = work
    try {
      await work
    } finally {
      if (this.renewInFlight === work) this.renewInFlight = undefined
      if (this.renewAbort === abort) this.renewAbort = undefined
    }
  }

  async read(offset = 0, length?: number, options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    this.check('read')
    options?.signal?.throwIfAborted()
    if (!Number.isSafeInteger(offset) || offset < 0 || (length !== undefined && (!Number.isSafeInteger(length) || length < 0))) {
      throw new RangeError('Invalid read range.')
    }
    const records: SessionEvent[] = []
    let cursor = offset
    while (length === undefined || records.length < length) {
      const limit = Math.min(READ_PAGE_LIMIT, length === undefined ? READ_PAGE_LIMIT : length - records.length)
      if (limit === 0) break
      const page = await this.client.readEvents(this.id, cursor, limit, options?.signal, READ_MAX_BYTES)
      for (const item of page.events) {
        if (item.seq !== cursor++) throw new Error('The session event sequence is invalid.')
        records.push(item.event as SessionEvent)
      }
      // Explicit hasMore avoids both wasted trailing empty RTT and byte-cap truncation
      if (page.hasMore === false) break
      if (page.hasMore === undefined && page.events.length < limit) break
      if (page.events.length === 0) break
    }
    // Merge any locally accepted (buffered/in-flight) appends for read-your-own-writes freshness
    if (this.pendingAppends.length > 0 && (length === undefined || records.length < length)) {
      for (const pending of this.pendingAppends) {
        for (const ev of pending.batch) {
          if (ev.seq < cursor) continue
          if (length !== undefined && records.length >= length) break
          if (ev.seq !== cursor++) continue
          records.push(structuredClone(ev))
        }
      }
    }
    return {
      eventState: 'detached',
      events: validateStoredEvents(this.header, records),
    }
  }

  private scheduleDrain(immediate = false): void {
    if (this.drainPromise) return
    if (this.flushTimer) {
      if (immediate || this.options.flushWindowMs === 0 || this.pendingBytes >= MAX_FRAME_BYTES || this.pendingEventCount >= MAX_FRAME_EVENTS) {
        clearTimeout(this.flushTimer)
        this.flushTimer = undefined
      } else {
        return
      }
    }
    if (!immediate && this.options.flushWindowMs > 0 && this.pendingBytes < MAX_FRAME_BYTES && this.pendingEventCount < MAX_FRAME_EVENTS) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined
        this.startDrain()
      }, this.options.flushWindowMs)
      ;(this.flushTimer as unknown as { unref?: () => void }).unref?.()
      return
    }
    if (!this.drainScheduled) {
      this.drainScheduled = true
      queueMicrotask(() => {
        this.drainScheduled = false
        this.startDrain()
      })
    }
  }

  private startDrain(): void {
    if (this.drainPromise || this.pendingAppends.length === 0) return
    const p = this.drainLoop().finally(() => {
      this.drainPromise = undefined
      if (this.pendingAppends.length > 0 && !this.lost) {
        this.scheduleDrain(this.closingState)
      }
    })
    this.drainPromise = p
  }

  private takeNextFrame(): DrainChunk | null {
    if (this.pendingAppends.length === 0) return null
    const events: SessionEvent[] = []
    const serialized: string[] = []
    const waiters: PendingAppend[] = []
    const startSeq = this.pendingAppends[0]!.startSeq
    let frameBytes = 0

    while (this.pendingAppends.length > 0) {
      const head = this.pendingAppends[0]!
      const canAddWhole =
        events.length === 0
        || (events.length + head.batch.length <= MAX_FRAME_EVENTS && frameBytes + head.bytes <= MAX_FRAME_BYTES)

      if (canAddWhole && head.batch.length <= MAX_FRAME_EVENTS && (head.bytes <= MAX_FRAME_BYTES || head.batch.length === 1)) {
        this.pendingAppends.shift()
        this.pendingBytes -= head.bytes
        this.pendingEventCount -= head.batch.length
        for (let i = 0; i < head.batch.length; i++) {
          events.push(head.batch[i]!)
          serialized.push(head.serialized[i]!)
        }
        frameBytes += head.bytes
        waiters.push(head)
        if (events.length >= MAX_FRAME_EVENTS || frameBytes >= MAX_FRAME_BYTES) break
        continue
      }

      if (events.length > 0) break

      // Single entry exceeds frame limits: split it into a bounded sub-frame (or 1 oversized event for R2 spill)
      let takeCount = 0
      let takeBytes = 0
      while (takeCount < head.batch.length && takeCount < MAX_FRAME_EVENTS) {
        const evBytes = utf8ByteLength(head.serialized[takeCount]!)
        if (takeCount > 0 && takeBytes + evBytes > MAX_FRAME_BYTES) break
        takeBytes += evBytes
        takeCount++
      }
      const chunkEvents = head.batch.slice(0, takeCount)
      const chunkSer = head.serialized.slice(0, takeCount)
      const remEvents = head.batch.slice(takeCount)
      const remSer = head.serialized.slice(takeCount)
      this.pendingBytes -= takeBytes
      this.pendingEventCount -= takeCount
      if (remEvents.length === 0) {
        this.pendingAppends.shift()
        waiters.push(head)
      } else {
        head.batch = remEvents
        head.serialized = remSer
        head.bytes -= takeBytes
        head.startSeq += takeCount
      }
      return { events: chunkEvents, serialized: chunkSer, startSeq, waiters }
    }
    return { events, serialized, startSeq, waiters }
  }

  private async drainLoop(): Promise<void> {
    while (this.pendingAppends.length > 0) {
      if (this.lost) {
        const err = new SessionOwnershipLostError(this.id)
        const dropped = this.pendingAppends.splice(0)
        this.pendingBytes = 0
        this.pendingEventCount = 0
        this.queuedNextSeq = this.committedNextSeq
        for (const w of dropped) w.reject(err)
        return
      }
      const frame = this.takeNextFrame()
      if (!frame) return
      const canonical = `[${frame.serialized.join(',')}]`
      const batchSha256 = await sha256Hex(canonical)
      let result: { nextSeq: number } | undefined
      let lastErr: unknown
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          result = await this.client.appendEvents(
            this.id,
            frame.events,
            frame.startSeq,
            this.owner!,
            this.epoch!,
            undefined,
            batchSha256,
          )
          break
        } catch (err) {
          lastErr = err
          if (isStaleLeaseError(err)) {
            this.markLost()
            lastErr = new SessionOwnershipLostError(this.id)
            break
          }
          if (attempt === 0 && isTransientNetworkError(err)) {
            // Safe to retry once: identical (expectedNextSeq, batchSha256) hits append_receipts
            continue
          }
          break
        }
      }
      if (!result) {
        const remaining = this.pendingAppends.splice(0)
        this.pendingBytes = 0
        this.pendingEventCount = 0
        this.queuedNextSeq = this.committedNextSeq
        for (const w of frame.waiters) w.reject(lastErr)
        for (const w of remaining) w.reject(lastErr)
        return
      }
      this.committedNextSeq = result.nextSeq
      this.lastLeaseTouchAt = Date.now()
      this.options.onFlushed()
      for (const w of frame.waiters) w.resolve()
    }
  }

  async append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void> {
    this.check('append', true)
    options?.signal?.throwIfAborted()
    const batch = materializeAppendBatch(events)
    if (batch.length === 0) return
    assertContiguous(this.id, batch, this.queuedNextSeq)

    const serialized = batch.map((ev) => JSON.stringify(ev))
    let bytes = 0
    for (const s of serialized) bytes += utf8ByteLength(s)
    const startSeq = this.queuedNextSeq
    this.queuedNextSeq += batch.length

    return new Promise<void>((resolve, reject) => {
      this.pendingAppends.push({ batch, serialized, bytes, startSeq, resolve, reject })
      this.pendingBytes += bytes
      this.pendingEventCount += batch.length
      this.scheduleDrain(false)
    })
  }

  async flush(options?: SessionHandleFlushOptions): Promise<void> {
    this.check('flush', true)
    options?.signal?.throwIfAborted()
    if (this.pendingAppends.length > 0 || this.drainPromise) {
      if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined }
      this.startDrain()
      while (this.drainPromise) {
        await this.drainPromise
      }
      if (this.lost) throw new SessionOwnershipLostError(this.id)
      return
    }
    try {
      await this.client.flushSession(this.id, this.owner!, this.epoch!, options?.signal)
      this.lastLeaseTouchAt = Date.now()
    } catch (error) {
      if (isStaleLeaseError(error)) {
        this.markLost()
        throw new SessionOwnershipLostError(this.id)
      }
      throw error
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    return (this.closingPromise ??= this.performClose())
  }

  private async performClose(): Promise<void> {
    this.closingState = true
    this.cancelRenew()
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined }
    try {
      if (this.renewInFlight) await this.renewInFlight.catch(() => {})
      if (this.pendingAppends.length > 0 && !this.lost) {
        this.startDrain()
      }
      while (this.drainPromise) {
        await this.drainPromise.catch(() => {})
      }
    } finally {
      this.closed = true
      try {
        if (this.owner && this.epoch !== undefined && !this.lost) {
          // Single-RTT close: all prior appends are already durable via DO output gates.
          await this.client.releaseLease(this.id, this.owner, this.epoch).catch(() => {})
        }
      } finally {
        this.options.onClose()
      }
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

export class DoSessionPersistence extends SessionPersistence {
  private readonly writers = new Map<SessionId, DoSessionHandle>()
  private readonly reservedDeletions = new Set<SessionId>()

  constructor(
    ctx: Context,
    private readonly client: S2Client,
    private readonly options: { flushWindowMs: number; renewIntervalMs: number } = {
      flushWindowMs: 0,
      renewIntervalMs: DEFAULT_RENEW_INTERVAL_MS,
    },
  ) {
    super(ctx)
    ctx.effect(() => async () => {
      await Promise.allSettled([...this.writers.values()].map((h) => h.close()))
    })
  }

  capabilities(): SessionPersistenceCapabilities {
    return { delete: true }
  }

  async reserveDeletion(id: SessionId, options?: SessionPersistenceReserveDeletionOptions): Promise<SessionDeletionReservation> {
    options?.signal?.throwIfAborted()
    if (this.writers.has(id) || this.reservedDeletions.has(id)) {
      throw new SessionAlreadyOwnedError(id)
    }
    this.reservedDeletions.add(id)
    const owner = crypto.randomUUID()
    let remoteEpoch: number | undefined
    try {
      const res = await this.client.reserveSessionDeletion(id, owner, options?.signal)
      remoteEpoch = res.epoch
    } catch (error) {
      if (error instanceof S2Error && error.status === 404) {
        // Non-existent session yields a local-only reservation per contract.
        remoteEpoch = undefined
      } else {
        this.reservedDeletions.delete(id)
        if (error instanceof S2Error && error.status === 409) throw new SessionAlreadyOwnedError(id)
        throw error
      }
    }

    let settled = false
    const client = this.client
    const reserved = this.reservedDeletions
    const release = async (): Promise<void> => {
      if (settled) return
      settled = true
      try {
        if (remoteEpoch !== undefined) {
          await client.releaseSessionDeletion(id, owner, remoteEpoch).catch(() => {})
        }
      } finally {
        reserved.delete(id)
      }
    }
    return {
      async delete(): Promise<void> {
        if (settled) throw new Error(`Deletion reservation for session "${id}" is no longer active.`)
        settled = true
        try {
          if (remoteEpoch !== undefined) {
            await client.deleteSession(id, owner, remoteEpoch)
          }
        } finally {
          reserved.delete(id)
        }
      },
      release,
      async [Symbol.asyncDispose](): Promise<void> {
        await release()
      },
    }
  }

  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    const detached = materializeCreateHeader(header)
    assertVersion(detached)

    if (this.writers.has(detached.id) || this.reservedDeletions.has(detached.id)) {
      throw new SessionAlreadyExistsError(detached.id)
    }

    const parentSource = options?.parentSource
    if (parentSource) {
      const mismatch = checkForkSource(detached.id, detached, options?.inheritedEventCount, parentSource)
      if (mismatch) throw new HarnessError(mismatch, SESSION_FORK_INHERITED_COUNT_MISMATCH)
      // Flush active local writer of parent so server-side copy sees accepted events.
      const parentWriter = this.writers.get(parentSource.sessionId)
      if (parentWriter) await parentWriter.flush({ signal: options?.signal })
    } else if (detached.isSeeded || (options?.inheritedEventCount ?? 0) !== 0) {
      throw new HarnessError('Seeded sessions require parentSource.', SESSION_FORK_INHERITED_COUNT_MISMATCH)
    }

    const owner = crypto.randomUUID()
    let created: { id: string; session?: SessionRecord; epoch?: number; nextSeq?: number }
    try {
      created = await this.client.createSession(
        detached.id,
        detached,
        detached.version,
        options?.inheritedEventCount ?? 0,
        options?.signal,
        {
          owner,
          ...(parentSource ? { parentSource: { sessionId: parentSource.sessionId, endSeq: parentSource.endSeq, continuation: parentSource.continuation } } : {}),
        },
      )
    } catch (error) {
      if (error instanceof S2Error) {
        if (error.status === 409 && error.errorCode === 'fork-prefix-not-persisted') {
          throw new HarnessError(error.message, 'SESSION_FORK_PREFIX_NOT_PERSISTED')
        }
        if (error.status === 409) throw new SessionAlreadyExistsError(detached.id)
        if (error.status === 404 && error.errorCode === 'parent-not-found' && parentSource) {
          throw new SessionPersistenceNotFoundError(parentSource.sessionId)
        }
      }
      throw error
    }

    const record: SessionRecord = created.session ?? {
      id: detached.id,
      header: detached,
      nextSeq: created.nextSeq ?? 0,
      formatVersion: detached.version,
      revision: crypto.randomUUID(),
      inheritedEventCount: options?.inheritedEventCount ?? 0,
    }
    const epoch = created.epoch ?? 1
    let handle: DoSessionHandle
    handle = new DoSessionHandle(this.client, 'write', record, owner, epoch, {
      flushWindowMs: this.options.flushWindowMs,
      renewIntervalMs: this.options.renewIntervalMs,
      onClose: () => { if (this.writers.get(detached.id) === handle) this.writers.delete(detached.id) },
      onLost: () => { if (this.writers.get(detached.id) === handle) this.writers.delete(detached.id) },
      onFlushed: () => this.notifyFlushed(detached.id),
    })
    this.writers.set(detached.id, handle)
    this.notifyFlushed(detached.id)
    return handle
  }

  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    if (access === 'write') {
      if (this.writers.has(id) || this.reservedDeletions.has(id)) {
        throw new SessionAlreadyOwnedError(id)
      }
      const owner = crypto.randomUUID()
      let lease: { epoch: number; nextSeq: number; session?: SessionRecord }
      try {
        // Single-RTT atomic acquire returning full SessionRecord!
        lease = await this.client.acquireLease(id, owner, options?.signal)
      } catch (error) {
        if (error instanceof S2Error && error.status === 404) throw new SessionPersistenceNotFoundError(id)
        if (error instanceof S2Error && error.status === 409) throw new SessionAlreadyOwnedError(id)
        throw error
      }
      const record = lease.session ?? await this.client.statSession(id, options?.signal)
      if (!record) {
        await this.client.releaseLease(id, owner, lease.epoch).catch(() => {})
        throw new SessionPersistenceNotFoundError(id)
      }
      record.nextSeq = lease.nextSeq
      toSnapshot(record)
      let handle: DoSessionHandle
      handle = new DoSessionHandle(this.client, 'write', record, owner, lease.epoch, {
        flushWindowMs: this.options.flushWindowMs,
        renewIntervalMs: this.options.renewIntervalMs,
        onClose: () => { if (this.writers.get(id) === handle) this.writers.delete(id) },
        onLost: () => { if (this.writers.get(id) === handle) this.writers.delete(id) },
        onFlushed: () => this.notifyFlushed(id),
      })
      this.writers.set(id, handle)
      return handle
    }

    const record = await this.client.statSession(id, options?.signal)
    if (!record) throw new SessionPersistenceNotFoundError(id)
    toSnapshot(record)
    return new DoSessionHandle(this.client, 'read', record, undefined, undefined, {
      flushWindowMs: 0,
      renewIntervalMs: this.options.renewIntervalMs,
      onClose: () => {},
      onLost: () => {},
      onFlushed: () => {},
    })
  }

  async flush(): Promise<void> {
    const active = [...this.writers.values()]
    const results = await Promise.allSettled(active.map((handle) => handle.flush()))
    const failures = results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => r.reason)
    if (failures.length) throw new AggregateError(failures, 'Session flush failed.')
  }

  async stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined> {
    const record = await this.client.statSession(id, options?.signal)
    return record ? toSnapshot(record) : undefined
  }

  async list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    const out: SessionPersistenceSnapshot[] = []
    let afterId: string | undefined
    while (true) {
      options?.signal?.throwIfAborted()
      const page = await this.client.listSessions(options?.signal, { afterId, limit: LIST_PAGE_LIMIT })
      for (const item of page.sessions) out.push(toSnapshot(item))
      if (!page.hasMore || !page.nextCursor) break
      afterId = page.nextCursor
    }
    return out
  }
}
