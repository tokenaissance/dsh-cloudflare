/** SQLite session storage with fenced writer leases. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, header TEXT NOT NULL, format_version INTEGER NOT NULL,
  next_seq INTEGER NOT NULL DEFAULT 0, revision TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL,
  body TEXT NOT NULL, PRIMARY KEY (session_id, seq)
);
CREATE TABLE IF NOT EXISTS writers (
  session_id TEXT PRIMARY KEY, owner TEXT NOT NULL, epoch INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`
const LEASE_MS = 30_000
const MAX_EVENTS = 2000
const MAX_BYTES = 4 * 1024 * 1024

type SessionRow = { id: string; header: string; format_version: number; next_seq: number; revision: string; inherited_count: number }
type Writer = { owner: string; epoch: number; updated_at: number }

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status })
}

export class SessionDO implements DurableObject {
  private readonly sql: SqlStorage

  constructor(private readonly state: DurableObjectState) {
    this.sql = state.storage.sql
    this.sql.exec(SCHEMA)
    const columns = this.sql.exec('PRAGMA table_info(sessions)').toArray() as Array<{ name: string }>
    if (!columns.some(column => column.name === 'inherited_count')) {
      this.sql.exec('ALTER TABLE sessions ADD COLUMN inherited_count INTEGER NOT NULL DEFAULT 0')
    }
  }

  async fetch(request: Request): Promise<Response> {
    try { return await this.route(request) } catch { return json({ error: 'invalid-request' }, 400) }
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const parts = url.pathname.split('/').filter(Boolean)
    const id = parts[2] ? decodeURIComponent(parts[2]) : undefined
    const tail = parts[3]
    if (parts.length > 4 || (id && (id.length > 256 || id.includes('/')))) return json({ error: 'invalid-path' }, 400)
    if (!id && request.method === 'GET') {
      const rows = this.sql.exec('SELECT id, header, format_version, next_seq, revision, inherited_count FROM sessions ORDER BY id').toArray() as SessionRow[]
      return json({ sessions: rows.map(row => this.snapshot(row)) })
    }
    if (!id) return json({ error: 'session-id-required' }, 400)
    const row = () => this.sql.exec('SELECT id, header, format_version, next_seq, revision, inherited_count FROM sessions WHERE id = ?', id).toArray()[0] as SessionRow | undefined
    const writer = () => this.sql.exec('SELECT owner, epoch, updated_at FROM writers WHERE session_id = ?', id).toArray()[0] as Writer | undefined

    if (!tail && request.method === 'GET') {
      const found = row()
      return found ? json(this.snapshot(found)) : json({ error: 'not-found' }, 404)
    }
    if (!tail && request.method === 'PUT') {
      const body = await request.json() as { header?: { id?: string; version?: number }; formatVersion?: number; inheritedEventCount?: number }
      if (!body.header || body.header.id !== id || !Number.isSafeInteger(body.formatVersion) || !Number.isSafeInteger(body.inheritedEventCount ?? 0) || (body.inheritedEventCount ?? 0) !== 0 || (body.header as { isSeeded?: boolean }).isSeeded) return json({ error: 'unsupported-header' }, 400)
      return this.state.storage.transactionSync(() => {
        if (row()) return json({ error: 'already-exists' }, 409)
        const now = Date.now()
        this.sql.exec('INSERT INTO sessions (id, header, format_version, next_seq, revision, created_at, updated_at, inherited_count) VALUES (?, ?, ?, 0, ?, ?, ?, 0)', id, JSON.stringify(body.header), body.formatVersion!, crypto.randomUUID(), now, now)
        return json({ id })
      })
    }
    if (tail === 'lease' && request.method === 'PUT') {
      const body = await request.json() as { owner?: string }
      if (typeof body.owner !== 'string' || body.owner.length < 16 || body.owner.length > 128) return json({ error: 'invalid-owner' }, 400)
      return this.state.storage.transactionSync(() => {
        if (!row()) return json({ error: 'not-found' }, 404)
        const previous = writer()
        const now = Date.now()
        if (previous?.owner && previous.owner !== body.owner && previous.updated_at + LEASE_MS > now) return json({ error: 'session-owned' }, 409)
        const sameOwner = previous !== undefined && previous.owner === body.owner && previous.updated_at + LEASE_MS > now
        const epoch = sameOwner ? previous!.epoch : (previous?.epoch ?? 0) + 1
        this.sql.exec('INSERT INTO writers (session_id, owner, epoch, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET owner = excluded.owner, epoch = excluded.epoch, updated_at = excluded.updated_at', id, body.owner!, epoch, now)
        return json({ epoch, nextSeq: row()!.next_seq })
      })
    }
    if (tail === 'lease' && request.method === 'DELETE') {
      const epoch = Number(url.searchParams.get('epoch'))
      const owner = url.searchParams.get('owner')
      return this.state.storage.transactionSync(() => {
        const current = writer()
        if (!current || current.owner !== owner || current.epoch !== epoch) return json({ error: 'stale-lease' }, 409)
        this.sql.exec('UPDATE writers SET owner = ?, updated_at = 0 WHERE session_id = ?', '', id)
        return new Response(null, { status: 204 })
      })
    }
    if (tail === 'flush' && request.method === 'POST') {
      const body = await request.json() as { owner?: string; epoch?: number }
      const current = writer()
      if (!current || current.owner !== body.owner || current.epoch !== body.epoch || current.updated_at + LEASE_MS <= Date.now()) return json({ error: 'stale-lease' }, 409)
      await this.state.storage.sync()
      return new Response(null, { status: 204 })
    }
    if (tail === 'events' && request.method === 'POST') {
      const raw = await request.text()
      if (new TextEncoder().encode(raw).byteLength > MAX_BYTES) return json({ error: 'append-too-large' }, 413)
      const body = JSON.parse(raw) as { events?: Array<{ type?: string; seq?: number }>; expectedNextSeq?: number; owner?: string; epoch?: number }
      if (!Array.isArray(body.events) || body.events.length > MAX_EVENTS || !Number.isSafeInteger(body.expectedNextSeq) || !Number.isSafeInteger(body.epoch) || typeof body.owner !== 'string') return json({ error: 'invalid-append' }, 400)
      return this.state.storage.transactionSync(() => {
        const found = row()
        if (!found) return json({ error: 'not-found' }, 404)
        const current = writer()
        if (!current || current.owner !== body.owner || current.epoch !== body.epoch || current.updated_at + LEASE_MS <= Date.now()) return json({ error: 'stale-lease' }, 409)
        if (found.next_seq !== body.expectedNextSeq) return json({ error: 'seq-conflict', nextSeq: found.next_seq }, 409)
        if (body.events!.some((event, i) => !event || typeof event.type !== 'string' || event.seq !== found.next_seq + i)) return json({ error: 'invalid-events' }, 400)
        let seq = found.next_seq
        for (const event of body.events!) this.sql.exec('INSERT INTO events (session_id, seq, type, body) VALUES (?, ?, ?, ?)', id, seq++, event.type!, JSON.stringify(event))
        if (seq !== found.next_seq) this.sql.exec('UPDATE sessions SET next_seq = ?, revision = ?, updated_at = ? WHERE id = ?', seq, crypto.randomUUID(), Date.now(), id)
        this.sql.exec('UPDATE writers SET updated_at = ? WHERE session_id = ?', Date.now(), id)
        return json({ nextSeq: seq })
      })
    }
    if (tail === 'events' && request.method === 'GET') {
      if (!row()) return json({ error: 'not-found' }, 404)
      const from = Number(url.searchParams.get('from') ?? '0')
      const limit = Number(url.searchParams.get('limit') ?? '500')
      if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENTS) return json({ error: 'invalid-range' }, 400)
      const rows = this.sql.exec('SELECT seq, body FROM events WHERE session_id = ? AND seq >= ? ORDER BY seq LIMIT ?', id, from, limit).toArray() as Array<{ seq: number; body: string }>
      return json({ events: rows.map(item => ({ seq: item.seq, event: JSON.parse(item.body) })), nextSeq: rows.length ? rows[rows.length - 1].seq + 1 : from })
    }
    return json({ error: 'not-found' }, 404)
  }

  private snapshot(row: SessionRow) {
    return { id: row.id, header: JSON.parse(row.header), nextSeq: row.next_seq, formatVersion: row.format_version, revision: row.revision, inheritedEventCount: row.inherited_count }
  }
}
