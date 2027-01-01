/**
 * SQLite-backed Durable Object for DSH sessions (v2 engine).
 *
 * Key design choices (Cloudflare DO SQLite limits verified):
 * - Schema version stored in `meta` table (PRAGMA user_version is unsupported
 *   in DO SQLite); constructor runs 1 SELECT when already at v2.
 * - `STRICT, WITHOUT ROWID` on `events`, `writers`, `append_receipts`,
 *   `blob_refs`, `kv_*`, `cred_*` (~50% lower rowsWritten & 1 B-tree seek).
 * - Multi-row batched INSERT capped at 14 rows/stmt (14 x 7 = 98 <= 100
 *   SQLITE_MAX_VARIABLE_NUMBER) and < 90 KiB SQL text.
 * - Streaming byte-bounded POST /events body read (no duplicate TextEncoder,
 *   no pre-check OOM); single events > 256 KiB spill to R2 first (R2-PUT-first
 *   ordering so crashes leave harmless orphans, never dangling references).
 * - Zero-parse raw JSON assembly on GET /events, GET /sessions, and
 *   GET /sessions/:id with byte-bounded pagination + explicit `hasMore`.
 * - Idempotent `append_receipts` (latest 64/session) + rolling `chain_digest`
 *   + monotonic `last_epoch` + `${incarnation}:${revision}` revision token.
 * - Output gates already guarantee durability on `transactionSync()` commit;
 *   POST /flush verifies + refreshes the lease without a `storage.sync()` TOCTOU.
 */
import { DurableObject } from 'cloudflare:workers'
import type { Env } from './env'

const SCHEMA_VERSION = '2'
const LEASE_MS = 30_000
const MAX_EVENTS = 2_000
const MAX_BATCH_BYTES = 4 * 1024 * 1024
const MAX_HEADER_BYTES = 64 * 1024
const R2_SPILL_THRESHOLD_BYTES = 256 * 1024
const MAX_INLINE_EVENT_BYTES = 1 * 1024 * 1024
const DEFAULT_READ_MAX_BYTES = 2 * 1024 * 1024
const MAX_READ_MAX_BYTES = 4 * 1024 * 1024
const DEFAULT_LIST_LIMIT = 500
const MAX_RECEIPTS_PER_SESSION = 64
const EVENTS_INSERT_BATCH_ROWS = 14 // 14 * 7 cols = 98 <= 100 bound params limit
const MAX_INSERT_SQL_BYTES = 90_000
const R2_READ_CONCURRENCY = 4
const CURRENT_FORMAT_VERSION = 4
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/
const DIGITS_RE = /^\d+$/

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  header TEXT NOT NULL,
  format_version INTEGER NOT NULL,
  incarnation TEXT NOT NULL,
  next_seq INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  last_epoch INTEGER NOT NULL DEFAULT 0,
  inherited_count INTEGER NOT NULL DEFAULT 0,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  chain_digest TEXT NOT NULL DEFAULT '',
  title TEXT,
  title_seq INTEGER,
  cwd TEXT,
  parent_session TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS sessions_created ON sessions(created_at DESC, id);
CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_session, created_at);

CREATE TABLE IF NOT EXISTS events (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  body TEXT,
  body_kind TEXT NOT NULL DEFAULT 'inline' CHECK (body_kind IN ('inline','r2')),
  body_bytes INTEGER NOT NULL,
  blob_key TEXT,
  PRIMARY KEY (session_id, seq)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS writers (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'write' CHECK (mode IN ('write','delete')),
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS append_receipts (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  first_seq INTEGER NOT NULL,
  last_seq INTEGER NOT NULL,
  batch_sha256 TEXT NOT NULL,
  owner TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  committed_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, first_seq)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS blob_refs (
  blob_key TEXT PRIMARY KEY,
  refs INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS kv_units (
  unit TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  global_json TEXT,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS kv_records (
  unit TEXT NOT NULL,
  table_name TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (unit, table_name, key)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS cred_refs (
  ref TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS cred_records (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  record_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
`

interface SessionRow {
  id: string
  header: string
  format_version: number
  incarnation: string
  next_seq: number
  revision: number
  last_epoch: number
  inherited_count: number
  size_bytes: number
  chain_digest: string
  title: string | null
  title_seq: number | null
  cwd: string | null
  parent_session: string | null
  created_at: number
  updated_at: number
}

interface WriterRow {
  owner: string
  epoch: number
  mode: 'write' | 'delete'
  updated_at: number
}

interface ReceiptRow {
  first_seq: number
  last_seq: number
  batch_sha256: string
  owner: string
  epoch: number
}

interface EventRow {
  seq: number
  body: string | null
  body_kind: 'inline' | 'r2'
  body_bytes: number
  blob_key: string | null
}

interface Metrics {
  sqlStmts: number
  rowsRead: number
  rowsWritten: number
  jsonParses: number
}

export interface SessionSnapshotDto {
  id: string
  header: unknown
  nextSeq: number
  formatVersion: number
  revision: string
  inheritedEventCount: number
  sizeBytes: number
  chainDigest: string
  title?: string
  cwd?: string
  parentSession?: string
  createdAt: number
  updatedAt: number
}

class ClientError extends Error {
  constructor(readonly code: string, readonly status: number, message?: string) {
    super(message ?? code)
  }
}

function json(value: unknown, status = 200, metrics?: Metrics, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({ 'content-type': 'application/json', ...(extraHeaders ?? {}) })
  if (metrics) applyMetricsHeaders(headers, metrics)
  return new Response(JSON.stringify(value), { status, headers })
}

function rawJson(body: string, status = 200, metrics?: Metrics, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({ 'content-type': 'application/json', ...(extraHeaders ?? {}) })
  if (metrics) applyMetricsHeaders(headers, metrics)
  return new Response(body, { status, headers })
}

function applyMetricsHeaders(headers: Headers, m: Metrics): void {
  headers.set('x-dsh-sql-stmts', String(m.sqlStmts))
  headers.set('x-dsh-rows-read', String(m.rowsRead))
  headers.set('x-dsh-rows-written', String(m.rowsWritten))
  headers.set('x-dsh-json-parses', String(m.jsonParses))
}

function isValidSessionId(id: string | undefined): id is string {
  return Boolean(id && id !== '.' && id !== '..' && SESSION_ID_RE.test(id))
}

function isValidOwner(owner: unknown): owner is string {
  return typeof owner === 'string' && owner.length >= 16 && owner.length <= 128
}

function revisionToken(row: Pick<SessionRow, 'incarnation' | 'revision'>): string {
  return `${row.incarnation}:${row.revision}`
}

/** Format a SessionRow as raw JSON without calling JSON.parse on `row.header`. */
function formatSnapshotRaw(row: SessionRow): string {
  const parts = [
    `"id":${JSON.stringify(row.id)}`,
    `"header":${row.header}`,
    `"nextSeq":${row.next_seq}`,
    `"formatVersion":${row.format_version}`,
    `"revision":${JSON.stringify(revisionToken(row))}`,
    `"inheritedEventCount":${row.inherited_count}`,
    `"sizeBytes":${row.size_bytes}`,
    `"chainDigest":${JSON.stringify(row.chain_digest)}`,
    `"createdAt":${row.created_at}`,
    `"updatedAt":${row.updated_at}`,
  ]
  if (row.title !== null) parts.push(`"title":${JSON.stringify(row.title)}`)
  if (row.cwd !== null) parts.push(`"cwd":${JSON.stringify(row.cwd)}`)
  if (row.parent_session !== null) parts.push(`"parentSession":${JSON.stringify(row.parent_session)}`)
  return `{${parts.join(',')}}`
}

async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  let hex = ''
  for (let i = 0; i < digest.length; i++) hex += digest[i]!.toString(16).padStart(2, '0')
  return hex
}

async function readStreamBounded(request: Request, maxBytes: number): Promise<string> {
  const cl = request.headers.get('content-length')
  if (cl !== null && DIGITS_RE.test(cl)) {
    const declared = Number(cl)
    if (declared > maxBytes) throw new ClientError('append-too-large', 413)
  }
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new ClientError('append-too-large', 413)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (chunks.length === 0) return ''
  if (chunks.length === 1) return decoder.decode(chunks[0]!)
  const merged = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    merged.set(c, off)
    off += c.byteLength
  }
  return decoder.decode(merged)
}

function parseJsonStrict<T>(raw: string, metrics: Metrics): T {
  try {
    metrics.jsonParses++
    return JSON.parse(raw) as T
  } catch {
    throw new ClientError('invalid-json', 400)
  }
}

async function readJsonBody<T>(request: Request, maxBytes: number, metrics: Metrics): Promise<T> {
  const raw = await readStreamBounded(request, maxBytes)
  return parseJsonStrict<T>(raw, metrics)
}

function safeDecodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg)
  } catch {
    throw new ClientError('invalid-path', 400)
  }
}

function extractTitle(event: Record<string, unknown>): string | null {
  if (event.type !== 'session/title') return null
  const data = event.data as { title?: unknown } | undefined
  return typeof data?.title === 'string' ? data.title : null
}

function classifyUnexpectedError(err: unknown): Response {
  const msg = err instanceof Error ? err.message : String(err)
  if (/SQLITE_FULL|database or disk is full|storage limit|exceeded/i.test(msg)) {
    console.error('SessionDO storage exhausted:', msg)
    return json({ error: 'storage-full' }, 507)
  }
  if (/SQLITE_BUSY|SQLITE_LOCKED|temporarily unavailable/i.test(msg)) {
    console.error('SessionDO transient storage error:', msg)
    return json({ error: 'storage-unavailable' }, 503)
  }
  console.error('SessionDO unexpected error:', msg)
  return json({ error: 'internal-error' }, 500)
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = next++
      if (idx >= items.length) break
      results[idx] = await fn(items[idx]!, idx)
    }
  })
  await Promise.all(workers)
  return results
}

export class SessionDO extends DurableObject<Env> {
  private readonly sql: SqlStorage
  private clock: () => number = () => Date.now()
  private foreignKeysEnabled = false

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    void ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema()
    })
  }

  /** Test hook for deterministic virtual-clock simulation. */
  setClock(fn: () => number): void {
    this.clock = fn
  }

  private exec(metrics: Metrics | undefined, query: string, ...bindings: unknown[]): SqlStorageCursor<Record<string, SqlStorageValue>> {
    const cursor = this.sql.exec(query, ...bindings)
    if (metrics) {
      metrics.sqlStmts++
      metrics.rowsRead += cursor.rowsRead ?? 0
      metrics.rowsWritten += cursor.rowsWritten ?? 0
    }
    return cursor
  }

  private ensureSchema(): void {
    try {
      this.sql.exec('PRAGMA foreign_keys = ON')
      this.foreignKeysEnabled = true
    } catch {
      this.foreignKeysEnabled = false
    }

    // Fast path: 1 query when meta already records schema_version = '2'.
    const metaExists = this.sql
      .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
      .toArray().length > 0
    if (metaExists) {
      const row = this.sql.exec("SELECT value FROM meta WHERE key = 'schema_version'").toArray()[0] as { value?: string } | undefined
      if (row?.value === SCHEMA_VERSION) return
    }

    // Check if an existing v1 schema needs in-place migration.
    const oldCols = this.sql.exec('PRAGMA table_info(sessions)').toArray() as Array<{ name: string }>
    const hasOldV1 = oldCols.length > 0 && !oldCols.some((c) => c.name === 'incarnation')

    if (hasOldV1) {
      this.ctx.storage.transactionSync(() => {
        const hasInherited = oldCols.some((c) => c.name === 'inherited_count')
        this.sql.exec('ALTER TABLE sessions RENAME TO sessions_v1')
        this.sql.exec('ALTER TABLE events RENAME TO events_v1')
        this.sql.exec('ALTER TABLE writers RENAME TO writers_v1')
        this.sql.exec(SCHEMA_V2)
        const inheritedExpr = hasInherited ? 'inherited_count' : '0'
        const v1Sessions = this.sql
          .exec(`SELECT id, header, format_version, next_seq, revision, ${inheritedExpr} AS inherited_count, created_at, updated_at FROM sessions_v1`)
          .toArray() as Array<{ id: string; header: string; format_version: number; next_seq: number; revision: string; inherited_count: number; created_at: number; updated_at: number }>
        for (const s of v1Sessions) {
          const sizeRow = this.sql.exec('SELECT COALESCE(SUM(LENGTH(CAST(body AS BLOB))), 0) AS sz FROM events_v1 WHERE session_id = ?', s.id).toArray()[0] as { sz: number } | undefined
          this.sql.exec(
            `INSERT INTO sessions (id, header, format_version, incarnation, next_seq, revision, last_epoch, inherited_count, size_bytes, chain_digest, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, '', ?, ?)`,
            s.id, s.header, s.format_version, s.revision || crypto.randomUUID(), s.next_seq, s.inherited_count, sizeRow?.sz ?? 0, s.created_at, s.updated_at,
          )
        }
        const v1Events = this.sql.exec('SELECT session_id, seq, type, body FROM events_v1 ORDER BY session_id, seq').toArray() as Array<{ session_id: string; seq: number; type: string; body: string }>
        for (let i = 0; i < v1Events.length; i += EVENTS_INSERT_BATCH_ROWS) {
          const slice = v1Events.slice(i, i + EVENTS_INSERT_BATCH_ROWS)
          const placeholders = slice.map(() => "(?, ?, ?, ?, 'inline', ?, NULL)").join(', ')
          const args: unknown[] = []
          for (const ev of slice) args.push(ev.session_id, ev.seq, ev.type, ev.body, encoder.encode(ev.body).byteLength)
          this.sql.exec(`INSERT INTO events (session_id, seq, type, body, body_kind, body_bytes, blob_key) VALUES ${placeholders}`, ...args)
        }
        const v1Writers = this.sql.exec('SELECT session_id, owner, epoch, updated_at FROM writers_v1').toArray() as Array<{ session_id: string; owner: string; epoch: number; updated_at: number }>
        for (const w of v1Writers) {
          this.sql.exec('UPDATE sessions SET last_epoch = MAX(last_epoch, ?) WHERE id = ?', w.epoch, w.session_id)
          if (w.owner && w.updated_at > 0) {
            this.sql.exec("INSERT INTO writers (session_id, owner, epoch, mode, updated_at) VALUES (?, ?, ?, 'write', ?)", w.session_id, w.owner, w.epoch, w.updated_at)
          }
        }
        this.sql.exec('DROP TABLE writers_v1')
        this.sql.exec('DROP TABLE events_v1')
        this.sql.exec('DROP TABLE sessions_v1')
        this.sql.exec("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", SCHEMA_VERSION)
      })
      return
    }

    this.ctx.storage.transactionSync(() => {
      this.sql.exec(SCHEMA_V2)
      this.sql.exec("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", SCHEMA_VERSION)
    })
  }

  /** Monotonic timestamp floor preventing clock skew from extending expired leases. */
  private monotonicNow(referenceTs?: number): number {
    return Math.max(this.clock(), referenceTs ?? 0)
  }

  private getSession(id: string, metrics: Metrics): SessionRow | undefined {
    const rows = this.exec(metrics, 'SELECT * FROM sessions WHERE id = ?', id).toArray()
    return rows[0] as unknown as SessionRow | undefined
  }

  private getWriter(id: string, metrics: Metrics): WriterRow | undefined {
    const rows = this.exec(metrics, 'SELECT owner, epoch, mode, updated_at FROM writers WHERE session_id = ?', id).toArray()
    return rows[0] as unknown as WriterRow | undefined
  }

  private insertEventsBatched(
    sessionId: string,
    rows: ReadonlyArray<{ seq: number; type: string; body: string | null; bodyKind: 'inline' | 'r2'; bodyBytes: number; blobKey: string | null }>,
    metrics: Metrics,
  ): void {
    let i = 0
    while (i < rows.length) {
      const batch: typeof rows[number][] = []
      let estBytes = 128
      while (i < rows.length && batch.length < EVENTS_INSERT_BATCH_ROWS) {
        const next = rows[i]!
        // Only placeholder markers go in SQL string, so SQL stays tiny; cap conservatively anyway.
        if (batch.length > 0 && estBytes + 48 > MAX_INSERT_SQL_BYTES) break
        batch.push(next)
        estBytes += 48
        i++
      }
      const placeholders = batch.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')
      const args: unknown[] = []
      for (const r of batch) args.push(sessionId, r.seq, r.type, r.body, r.bodyKind, r.bodyBytes, r.blobKey)
      this.exec(metrics, `INSERT INTO events (session_id, seq, type, body, body_kind, body_bytes, blob_key) VALUES ${placeholders}`, ...args)
      for (const r of batch) {
        if (r.bodyKind === 'r2' && r.blobKey) {
          this.exec(metrics, 'INSERT INTO blob_refs (blob_key, refs) VALUES (?, 1) ON CONFLICT(blob_key) DO UPDATE SET refs = refs + 1', r.blobKey)
        }
      }
    }
  }

  /** Typed RPC entrypoint for direct Worker -> SessionDO calls. */
  async listSessionsRpc(afterId?: string, limit = DEFAULT_LIST_LIMIT): Promise<{ sessions: SessionSnapshotDto[]; nextCursor: string | null; hasMore: boolean }> {
    const m: Metrics = { sqlStmts: 0, rowsRead: 0, rowsWritten: 0, jsonParses: 0 }
    const clamped = Math.max(1, Math.min(MAX_EVENTS, limit))
    const rows = (afterId
      ? this.exec(m, 'SELECT * FROM sessions WHERE id > ? ORDER BY id LIMIT ?', afterId, clamped + 1)
      : this.exec(m, 'SELECT * FROM sessions ORDER BY id LIMIT ?', clamped + 1)
    ).toArray() as unknown as SessionRow[]
    const hasMore = rows.length > clamped
    const slice = hasMore ? rows.slice(0, clamped) : rows
    return {
      sessions: slice.map((r) => ({
        id: r.id,
        header: JSON.parse(r.header),
        nextSeq: r.next_seq,
        formatVersion: r.format_version,
        revision: revisionToken(r),
        inheritedEventCount: r.inherited_count,
        sizeBytes: r.size_bytes,
        chainDigest: r.chain_digest,
        ...(r.title !== null ? { title: r.title } : {}),
        ...(r.cwd !== null ? { cwd: r.cwd } : {}),
        ...(r.parent_session !== null ? { parentSession: r.parent_session } : {}),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
      nextCursor: hasMore && slice.length > 0 ? slice[slice.length - 1]!.id : null,
      hasMore,
    }
  }

  async fetch(request: Request): Promise<Response> {
    const metrics: Metrics = { sqlStmts: 0, rowsRead: 0, rowsWritten: 0, jsonParses: 0 }
    const wantMetrics = request.headers.get('x-dsh-metrics') === '1'
    try {
      return await this.route(request, metrics, wantMetrics ? metrics : undefined)
    } catch (err) {
      if (err instanceof ClientError) {
        return json({ error: err.code, message: err.message }, err.status, wantMetrics ? metrics : undefined)
      }
      return classifyUnexpectedError(err)
    }
  }

  private async route(request: Request, metrics: Metrics, exposeMetrics: Metrics | undefined): Promise<Response> {
    const url = new URL(request.url)
    const rawParts = url.pathname.split('/').filter(Boolean)
    if (rawParts[0] !== 'v1' || rawParts[1] !== 'sessions') {
      return json({ error: 'not-found' }, 404, exposeMetrics)
    }
    return this.routeSessions(request, url, rawParts, metrics, exposeMetrics)
  }

  private async routeSessions(
    request: Request,
    url: URL,
    rawParts: string[],
    metrics: Metrics,
    exposeMetrics: Metrics | undefined,
  ): Promise<Response> {
    const userScope = encodeURIComponent(request.headers.get('x-dsh-user') ?? 'default')

    // GET /v1/sessions (keyset-paginated, byte-bounded, zero-parse raw JSON)
    if (rawParts.length === 2) {
      if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, exposeMetrics, { allow: 'GET' })
      const afterId = url.searchParams.get('afterId') ?? undefined
      const limitRaw = url.searchParams.get('limit')
      const limit = limitRaw ? Number(limitRaw) : DEFAULT_LIST_LIMIT
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENTS) throw new ClientError('invalid-range', 400)
      const maxBytesRaw = url.searchParams.get('maxBytes')
      const maxBytes = maxBytesRaw ? Math.min(MAX_READ_MAX_BYTES, Math.max(1024, Number(maxBytesRaw))) : DEFAULT_READ_MAX_BYTES
      const cursor = afterId
        ? this.exec(metrics, 'SELECT * FROM sessions WHERE id > ? ORDER BY id LIMIT ?', afterId, limit + 1)
        : this.exec(metrics, 'SELECT * FROM sessions ORDER BY id LIMIT ?', limit + 1)
      const items: string[] = []
      let totalBytes = 64
      let lastId: string | null = null
      let hasMore = false
      for (const raw of cursor) {
        const row = raw as unknown as SessionRow
        if (items.length >= limit || (items.length > 0 && totalBytes >= maxBytes)) {
          hasMore = true
          break
        }
        const entry = formatSnapshotRaw(row)
        items.push(entry)
        totalBytes += entry.length + 1
        lastId = row.id
      }
      return rawJson(`{"sessions":[${items.join(',')}],"nextCursor":${hasMore && lastId ? JSON.stringify(lastId) : 'null'},"hasMore":${hasMore}}`, 200, exposeMetrics)
    }

    if (rawParts.length > 6) throw new ClientError('invalid-path', 400)
    const id = safeDecodeSegment(rawParts[2]!)
    if (!isValidSessionId(id)) throw new ClientError('invalid-path', 400)
    const tail = rawParts[3]
    const subtail = rawParts[4]

    // GET /v1/sessions/:id
    if (!tail && request.method === 'GET') {
      const found = this.getSession(id, metrics)
      if (!found) return json({ error: 'not-found' }, 404, exposeMetrics)
      return rawJson(formatSnapshotRaw(found), 200, exposeMetrics)
    }

    // PUT /v1/sessions/:id (atomic create + optional write lease)
    if (!tail && request.method === 'PUT') {
      const body = await readJsonBody<{
        header?: { id?: unknown; version?: unknown; isSeeded?: unknown; cwd?: unknown; parentSession?: unknown; createdAt?: unknown }
        formatVersion?: unknown
        inheritedEventCount?: unknown
        owner?: unknown
      }>(request, MAX_HEADER_BYTES * 2, metrics)
      if (!body.header || typeof body.header !== 'object') throw new ClientError('unsupported-header', 400)
      if (body.header.id !== id) throw new ClientError('unsupported-header', 400)
      if (typeof body.formatVersion !== 'number' || !Number.isSafeInteger(body.formatVersion) || body.formatVersion !== CURRENT_FORMAT_VERSION) {
        throw new ClientError('unsupported-header', 400)
      }
      if (body.header.version !== body.formatVersion) throw new ClientError('unsupported-header', 400)
      const inherited = body.inheritedEventCount ?? 0
      if (typeof inherited !== 'number' || !Number.isSafeInteger(inherited) || inherited !== 0 || body.header.isSeeded) {
        throw new ClientError('unsupported-header', 400)
      }
      if (body.owner !== undefined && !isValidOwner(body.owner)) throw new ClientError('invalid-owner', 400)
      const headerJson = JSON.stringify(body.header)
      if (encoder.encode(headerJson).byteLength > MAX_HEADER_BYTES) throw new ClientError('header-too-large', 413)
      const cwd = typeof body.header.cwd === 'string' ? body.header.cwd : null
      const parentSession = typeof body.header.parentSession === 'string' ? body.header.parentSession : null
      return this.ctx.storage.transactionSync(() => {
        if (this.getSession(id, metrics)) return json({ error: 'already-exists' }, 409, exposeMetrics)
        const now = this.monotonicNow()
        const incarnation = crypto.randomUUID()
        const epoch = body.owner !== undefined ? 1 : 0
        this.exec(
          metrics,
          `INSERT INTO sessions (id, header, format_version, incarnation, next_seq, revision, last_epoch, inherited_count, size_bytes, chain_digest, cwd, parent_session, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, ?, 0, 0, '', ?, ?, ?, ?)`,
          id, headerJson, body.formatVersion as number, incarnation, epoch, cwd, parentSession, now, now,
        )
        if (body.owner !== undefined) {
          this.exec(metrics, "INSERT INTO writers (session_id, owner, epoch, mode, updated_at) VALUES (?, ?, 1, 'write', ?)", id, body.owner, now)
        }
        const created = this.getSession(id, metrics)!
        return rawJson(
          `{"id":${JSON.stringify(id)},"session":${formatSnapshotRaw(created)},"nextSeq":0${body.owner !== undefined ? ',"epoch":1' : ''}}`,
          200,
          exposeMetrics,
        )
      })
    }

    // PUT /v1/sessions/:id/lease (reads session once, returns { epoch, nextSeq, session })
    if (tail === 'lease' && request.method === 'PUT') {
      const body = await readJsonBody<{ owner?: unknown }>(request, 4096, metrics)
      if (!isValidOwner(body.owner)) throw new ClientError('invalid-owner', 400)
      return this.ctx.storage.transactionSync(() => {
        const found = this.getSession(id, metrics)
        if (!found) return json({ error: 'not-found' }, 404, exposeMetrics)
        const previous = this.getWriter(id, metrics)
        const now = this.monotonicNow(previous?.updated_at)
        const active = previous !== undefined && previous.updated_at + LEASE_MS > now
        if (active && (previous!.mode === 'delete' || previous!.owner !== body.owner)) {
          return json({ error: 'session-owned' }, 409, exposeMetrics)
        }
        const sameActiveOwner = active && previous!.mode === 'write' && previous!.owner === body.owner
        const epoch = sameActiveOwner ? previous!.epoch : Math.max(found.last_epoch, previous?.epoch ?? 0) + 1
        this.exec(
          metrics,
          `INSERT INTO writers (session_id, owner, epoch, mode, updated_at) VALUES (?, ?, ?, 'write', ?)
           ON CONFLICT(session_id) DO UPDATE SET owner = excluded.owner, epoch = excluded.epoch, mode = 'write', updated_at = excluded.updated_at`,
          id, body.owner, epoch, now,
        )
        if (!sameActiveOwner) {
          this.exec(metrics, 'UPDATE sessions SET last_epoch = ? WHERE id = ?', epoch, id)
        }
        return rawJson(`{"epoch":${epoch},"nextSeq":${found.next_seq},"expiresAt":${now + LEASE_MS},"session":${formatSnapshotRaw(found)}}`, 200, exposeMetrics)
      })
    }

    // DELETE /v1/sessions/:id/lease
    if (tail === 'lease' && request.method === 'DELETE') {
      const owner = url.searchParams.get('owner')
      const epochRaw = url.searchParams.get('epoch')
      const epoch = epochRaw !== null && DIGITS_RE.test(epochRaw) ? Number(epochRaw) : NaN
      if (!isValidOwner(owner) || !Number.isSafeInteger(epoch) || epoch <= 0) {
        throw new ClientError('invalid-lease', 400)
      }
      return this.ctx.storage.transactionSync(() => {
        const current = this.getWriter(id, metrics)
        if (!current || current.mode !== 'write' || current.owner !== owner || current.epoch !== epoch) {
          return json({ error: 'stale-lease' }, 409, exposeMetrics)
        }
        this.exec(metrics, 'DELETE FROM writers WHERE session_id = ?', id)
        return new Response(null, { status: 204, headers: exposeMetrics ? metricsHeaders(exposeMetrics) : undefined })
      })
    }

    // POST /v1/sessions/:id/lease/renew (strict non-mutating on expired/mismatched)
    if (tail === 'lease' && subtail === 'renew' && request.method === 'POST') {
      const body = await readJsonBody<{ owner?: unknown; epoch?: unknown }>(request, 4096, metrics)
      if (!isValidOwner(body.owner) || typeof body.epoch !== 'number' || !Number.isSafeInteger(body.epoch) || body.epoch <= 0) {
        throw new ClientError('invalid-lease', 400)
      }
      return this.ctx.storage.transactionSync(() => {
        const current = this.getWriter(id, metrics)
        const now = this.monotonicNow(current?.updated_at)
        if (!current || current.mode !== 'write' || current.owner !== body.owner || current.epoch !== body.epoch || current.updated_at + LEASE_MS <= now) {
          return json({ error: 'stale-lease' }, 409, exposeMetrics)
        }
        this.exec(metrics, 'UPDATE writers SET updated_at = ? WHERE session_id = ?', now, id)
        const found = this.getSession(id, metrics)
        return json({ epoch: current.epoch, nextSeq: found?.next_seq ?? 0, expiresAt: now + LEASE_MS }, 200, exposeMetrics)
      })
    }

    if (subtail) return json({ error: 'not-found' }, 404, exposeMetrics)

    // POST /v1/sessions/:id/flush (lease-verified barrier; DO output gates guarantee durability)
    if (tail === 'flush' && request.method === 'POST') {
      const body = await readJsonBody<{ owner?: unknown; epoch?: unknown }>(request, 4096, metrics)
      if (!isValidOwner(body.owner) || typeof body.epoch !== 'number' || !Number.isSafeInteger(body.epoch) || body.epoch <= 0) {
        throw new ClientError('invalid-lease', 400)
      }
      return this.ctx.storage.transactionSync(() => {
        const current = this.getWriter(id, metrics)
        const now = this.monotonicNow(current?.updated_at)
        if (!current || current.mode !== 'write' || current.owner !== body.owner || current.epoch !== body.epoch || current.updated_at + LEASE_MS <= now) {
          return json({ error: 'stale-lease' }, 409, exposeMetrics)
        }
        this.exec(metrics, 'UPDATE writers SET updated_at = ? WHERE session_id = ?', now, id)
        return new Response(null, { status: 204, headers: exposeMetrics ? metricsHeaders(exposeMetrics) : undefined })
      })
    }

    // POST /v1/sessions/:id/events (streaming bounded, R2 spill >256 KiB, batched INSERT, idempotency receipts)
    if (tail === 'events' && request.method === 'POST') {
      const raw = await readStreamBounded(request, MAX_BATCH_BYTES)
      const body = parseJsonStrict<{
        events?: unknown
        expectedNextSeq?: unknown
        owner?: unknown
        epoch?: unknown
        batchSha256?: unknown
      }>(raw, metrics)
      if (
        !Array.isArray(body.events)
        || body.events.length > MAX_EVENTS
        || typeof body.expectedNextSeq !== 'number' || !Number.isSafeInteger(body.expectedNextSeq) || body.expectedNextSeq < 0
        || typeof body.epoch !== 'number' || !Number.isSafeInteger(body.epoch) || body.epoch <= 0
        || !isValidOwner(body.owner)
      ) {
        throw new ClientError('invalid-append', 400)
      }
      const events = body.events as Array<Record<string, unknown>>
      const serialized: string[] = new Array(events.length)
      const byteSizes: number[] = new Array(events.length)
      const eventTypes: string[] = new Array(events.length)
      let addedBytes = 0
      let newTitle: string | null = null
      let newTitleSeq: number | null = null
      const expectedNextSeq = body.expectedNextSeq
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]
        if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string' || ev.type.length === 0 || ev.type.length > 128) {
          throw new ClientError('invalid-events', 400)
        }
        const s = JSON.stringify(ev)
        const b = encoder.encode(s).byteLength
        if (!this.env.BLOBS && b > MAX_INLINE_EVENT_BYTES) throw new ClientError('event-too-large', 413)
        serialized[i] = s
        byteSizes[i] = b
        eventTypes[i] = ev.type
        addedBytes += b
        const t = extractTitle(ev)
        if (t !== null) {
          newTitle = t
          newTitleSeq = expectedNextSeq + i
        }
      }

      // Compute deterministic batch SHA-256 over the exact serialized events
      const canonicalBatch = `[${serialized.join(',')}]`
      const batchSha256 = await sha256Hex(canonicalBatch)
      if (typeof body.batchSha256 === 'string' && body.batchSha256 !== batchSha256) {
        throw new ClientError('batch-digest-mismatch', 400)
      }

      // Spill single oversized events to R2 BEFORE transactionSync (R2-PUT-first crash safety).
      const prepared: Array<{ seq: number; type: string; body: string | null; bodyKind: 'inline' | 'r2'; bodyBytes: number; blobKey: string | null }> = new Array(events.length)
      const spillTargets: Array<{ index: number; key: string; payload: string; bytes: number }> = []
      for (let i = 0; i < events.length; i++) {
        if (byteSizes[i]! > R2_SPILL_THRESHOLD_BYTES && this.env.BLOBS) {
          const evHash = await sha256Hex(serialized[i]!)
          const blobKey = `ev/${userScope}/${evHash}`
          spillTargets.push({ index: i, key: blobKey, payload: serialized[i]!, bytes: byteSizes[i]! })
          prepared[i] = { seq: expectedNextSeq + i, type: eventTypes[i]!, body: null, bodyKind: 'r2', bodyBytes: byteSizes[i]!, blobKey }
        } else {
          prepared[i] = { seq: expectedNextSeq + i, type: eventTypes[i]!, body: serialized[i]!, bodyKind: 'inline', bodyBytes: byteSizes[i]!, blobKey: null }
        }
      }
      if (spillTargets.length > 0) {
        await mapWithConcurrency(spillTargets, R2_READ_CONCURRENCY, async (target) => {
          await this.env.BLOBS.put(target.key, encoder.encode(target.payload), {
            httpMetadata: { contentType: 'application/json' },
            onlyIf: { etagDoesNotMatch: '*' },
          })
        })
      }

      const prevRow = this.getSession(id, metrics)
      const prevChain = prevRow?.chain_digest ?? ''
      const nextChainDigest = events.length > 0
        ? await sha256Hex(`${prevChain}:${batchSha256}`)
        : prevChain

      return this.ctx.storage.transactionSync(() => {
        const found = this.getSession(id, metrics)
        if (!found) return json({ error: 'not-found' }, 404, exposeMetrics)
        const current = this.getWriter(id, metrics)
        const now = this.monotonicNow(current?.updated_at)
        if (!current || current.mode !== 'write' || current.owner !== body.owner || current.epoch !== body.epoch || current.updated_at + LEASE_MS <= now) {
          return json({ error: 'stale-lease' }, 409, exposeMetrics)
        }
        if (found.next_seq !== expectedNextSeq) {
          if (found.next_seq > expectedNextSeq && events.length > 0) {
            const receipt = this.exec(
              metrics,
              'SELECT first_seq, last_seq, batch_sha256, owner, epoch FROM append_receipts WHERE session_id = ? AND first_seq = ?',
              id, expectedNextSeq,
            ).toArray()[0] as unknown as ReceiptRow | undefined
            if (
              receipt
              && receipt.batch_sha256 === batchSha256
              && receipt.owner === body.owner
              && receipt.epoch === body.epoch
              && receipt.last_seq === expectedNextSeq + events.length - 1
            ) {
              this.exec(metrics, 'UPDATE writers SET updated_at = ? WHERE session_id = ?', now, id)
              return json({ nextSeq: receipt.last_seq + 1, deduplicated: true, revision: revisionToken(found) }, 200, exposeMetrics)
            }
          }
          return json({ error: 'seq-conflict', nextSeq: found.next_seq }, 409, exposeMetrics)
        }

        if (events.length === 0) {
          this.exec(metrics, 'UPDATE writers SET updated_at = ? WHERE session_id = ?', now, id)
          return json({ nextSeq: found.next_seq, revision: revisionToken(found) }, 200, exposeMetrics)
        }
        for (let i = 0; i < events.length; i++) {
          if (events[i]!.seq !== expectedNextSeq + i) {
            return json({ error: 'invalid-events', message: 'invalid-events' }, 400, exposeMetrics)
          }
        }

        this.insertEventsBatched(id, prepared, metrics)
        const newNextSeq = expectedNextSeq + events.length
        const newRevision = found.revision + 1
        const newSizeBytes = found.size_bytes + addedBytes
        const newChainDigest = nextChainDigest
        if (newTitle !== null) {
          this.exec(
            metrics,
            'UPDATE sessions SET next_seq = ?, revision = ?, size_bytes = ?, chain_digest = ?, title = ?, title_seq = ?, updated_at = ? WHERE id = ?',
            newNextSeq, newRevision, newSizeBytes, newChainDigest, newTitle, newTitleSeq, now, id,
          )
        } else {
          this.exec(
            metrics,
            'UPDATE sessions SET next_seq = ?, revision = ?, size_bytes = ?, chain_digest = ?, updated_at = ? WHERE id = ?',
            newNextSeq, newRevision, newSizeBytes, newChainDigest, now, id,
          )
        }
        this.exec(
          metrics,
          'INSERT INTO append_receipts (session_id, first_seq, last_seq, batch_sha256, owner, epoch, committed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          id, expectedNextSeq, newNextSeq - 1, batchSha256, body.owner, body.epoch, now,
        )
        // Bound receipts to latest 64 per session
        this.exec(
          metrics,
          'DELETE FROM append_receipts WHERE session_id = ? AND first_seq NOT IN (SELECT first_seq FROM append_receipts WHERE session_id = ? ORDER BY first_seq DESC LIMIT ?)',
          id, id, MAX_RECEIPTS_PER_SESSION,
        )
        this.exec(metrics, 'UPDATE writers SET updated_at = ? WHERE session_id = ?', now, id)
        return json({ nextSeq: newNextSeq, revision: `${found.incarnation}:${newRevision}`, chainDigest: newChainDigest }, 200, exposeMetrics)
      })
    }

    // GET /v1/sessions/:id/events (zero-parse raw JSON, byte-bounded, explicit hasMore, skips session SELECT when non-empty)
    if (tail === 'events' && request.method === 'GET') {
      const fromRaw = url.searchParams.get('from') ?? '0'
      const limitRaw = url.searchParams.get('limit') ?? '500'
      const from = DIGITS_RE.test(fromRaw) ? Number(fromRaw) : NaN
      const limit = DIGITS_RE.test(limitRaw) ? Number(limitRaw) : NaN
      if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENTS) {
        throw new ClientError('invalid-range', 400)
      }
      const maxBytesRaw = url.searchParams.get('maxBytes')
      const maxBytes = maxBytesRaw && DIGITS_RE.test(maxBytesRaw)
        ? Math.min(MAX_READ_MAX_BYTES, Math.max(1024, Number(maxBytesRaw)))
        : DEFAULT_READ_MAX_BYTES

      const cursor = this.exec(
        metrics,
        'SELECT seq, body, body_kind, body_bytes, blob_key FROM events WHERE session_id = ? AND seq >= ? ORDER BY seq LIMIT ?',
        id, from, limit + 1,
      )
      const selected: EventRow[] = []
      let accumBytes = 0
      let hasMore = false
      for (const raw of cursor) {
        const row = raw as unknown as EventRow
        if (selected.length >= limit || (selected.length > 0 && accumBytes >= maxBytes)) {
          hasMore = true
          break
        }
        selected.push(row)
        accumBytes += row.body_bytes + 24
      }
      if (selected.length === 0) {
        if (!this.getSession(id, metrics)) return json({ error: 'not-found' }, 404, exposeMetrics)
        return rawJson(`{"events":[],"nextSeq":${from},"hasMore":false}`, 200, exposeMetrics)
      }
      // Hydrate any R2-spilled events with bounded concurrency (<= 4 of 6 outbound connections)
      const r2Indices: number[] = []
      for (let i = 0; i < selected.length; i++) {
        if (selected[i]!.body_kind === 'r2') r2Indices.push(i)
      }
      if (r2Indices.length > 0) {
        await mapWithConcurrency(r2Indices, R2_READ_CONCURRENCY, async (idx) => {
          const item = selected[idx]!
          if (!item.blob_key || !this.env.BLOBS) throw new Error('missing R2 binding for spilled event')
          const obj = await this.env.BLOBS.get(item.blob_key)
          if (!obj) throw new Error(`missing spilled event blob ${item.blob_key}`)
          item.body = await obj.text()
        })
      }
      const encoded = selected.map((item) => `{"seq":${item.seq},"event":${item.body}}`).join(',')
      const nextSeq = selected[selected.length - 1]!.seq + 1
      return rawJson(`{"events":[${encoded}],"nextSeq":${nextSeq},"hasMore":${hasMore}}`, 200, exposeMetrics)
    }

    return json({ error: 'not-found' }, 404, exposeMetrics)
  }
}

function metricsHeaders(m: Metrics): Headers {
  const h = new Headers()
  applyMetricsHeaders(h, m)
  return h
}
