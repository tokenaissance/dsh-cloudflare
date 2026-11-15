/**
 * Durable session persistence backed by a Durable Object's SQLite event table.
 * Implements `ctx.sessionPersistence`; see docs/do-sqlite-schema.md.
 * @module @tokenaissance/dsh-session-persistence-do
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {
  SessionAccess,
  SessionHandle,
  SessionHandleReadResult,
  SessionPersistenceCreateOptions,
  SessionPersistenceListOptions,
  SessionPersistenceOpenOptions,
  SessionPersistenceSnapshot,
  SessionPersistenceStatOptions,
} from '@deepseek-ai/dsh-session-persistence'
import { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { S2Client } from '@tokenaissance/dsh-s2-core'

export interface Config {
  /** Worker base URL of the user's S2 deployment */
  endpoint: string
  /** Bearer token minted per container */
  token?: string
  /** Coalesce appends for this many ms before one RPC (0 = per append) */
  flushWindowMs?: number
}

export const name = 'session-persistence-do'

/** Loader schema. */
export const Config: z<Config> = z.object({
  endpoint: z.string().required(),
  token: z.string(),
  flushWindowMs: z.natural().default(0),
})

/** Mount the DO-backed persistence service. */
export function apply(ctx: Context, config: Config): void {
  ctx.plugin(new DoSessionPersistence(ctx, new S2Client(config)))
}

/** One open channel; every read/write goes through it. */
class DoSessionHandle implements SessionHandle {
  constructor(
    private readonly client: S2Client,
    private readonly id: SessionId,
    private readonly access: SessionAccess,
  ) {}

  async read(_from?: unknown): Promise<SessionHandleReadResult> {
    // TODO: map the handle cursor to DO seq; batch size from the contract.
    throw new Error('TODO: DoSessionHandle.read')
  }

  async append(..._events: SessionEvent[]): Promise<void> {
    // TODO: coalesce per flushWindowMs; send expectedNextSeq to prove single-writer.
    throw new Error('TODO: DoSessionHandle.append')
  }

  async flush(): Promise<void> {
    // TODO: durability barrier — wait until the DO acknowledges the append.
    throw new Error('TODO: DoSessionHandle.flush')
  }

  async close(): Promise<void> {
    // TODO: idempotent, uncancellable; flush pending appends first.
  }
}

/** `ctx.sessionPersistence` provider over the S2 Worker/DO. */
class DoSessionPersistence extends SessionPersistence {
  constructor(
    ctx: Context,
    private readonly client: S2Client,
  ) {
    super(ctx, 'sessionPersistence')
  }

  async create(_header: SessionHeader, _options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    // TODO: POST /v1/sessions; the DO enforces unique id + format version.
    throw new Error('TODO: create')
  }

  async open(id: SessionId, access: SessionAccess, _options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    // TODO: a write open reserves ownership in the DO (single writer); a second writer is refused.
    return new DoSessionHandle(this.client, id, access)
  }

  async stat(_id: SessionId, _options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined> {
    // TODO: GET /v1/sessions/:id
    throw new Error('TODO: stat')
  }

  async list(_options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    // TODO: GET /v1/sessions (contract has no pagination; see docs/do-sqlite-schema.md §10)
    throw new Error('TODO: list')
  }
}
