/**
 * Session event table in Durable Object SQLite (docs/do-sqlite-schema.md).
 * The DO is the single writer; `expectedNextSeq` is an optimistic CAS.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  header TEXT NOT NULL,
  format_version INTEGER NOT NULL,
  next_seq INTEGER NOT NULL DEFAULT 0,
  revision TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
`

type SessionRow = { id: string; header: string; format_version: number; next_seq: number; revision: string }

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

export class SessionDO implements DurableObject {
  private readonly sql: SqlStorage

  constructor(private readonly state: DurableObjectState) {
    this.sql = state.storage.sql
    this.sql.exec(SCHEMA)
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const parts = url.pathname.split('/').filter(Boolean) // v1 sessions :id ...
    const id = parts[2] ? decodeURIComponent(parts[2]) : undefined
    const tail = parts[3]

    // GET /v1/sessions — list (no pagination in the contract; see schema doc §10)
    if (!id && request.method === 'GET') {
      const rows = this.sql.exec('SELECT id, header, format_version, next_seq, revision FROM sessions ORDER BY updated_at DESC LIMIT 500').toArray() as SessionRow[]
      return json({ sessions: rows.map((r) => ({ id: r.id, header: JSON.parse(r.header), nextSeq: r.next_seq, formatVersion: r.format_version })) })
    }
    if (!id) return json({ error: 'session id required' }, 400)

    if (!tail && request.method === 'GET') {
      const row = this.sql.exec('SELECT id, header, format_version, next_seq, revision FROM sessions WHERE id = ?', id).toArray()[0] as SessionRow | undefined
      return row
        ? json({ id: row.id, header: JSON.parse(row.header), nextSeq: row.next_seq, formatVersion: row.format_version, revision: row.revision })
        : json(null, 404)
    }

    if (!tail && request.method === 'PUT') {
      // create: header + format version; idempotent on the same header.
      const body = (await request.json()) as { header: unknown; formatVersion: number }
      this.sql.exec(
        'INSERT INTO sessions (id, header, format_version, next_seq, revision, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
        id, JSON.stringify(body.header), body.formatVersion, '', Date.now(), Date.now(),
      )
      return json({ id })
    }

    if (tail === 'events' && request.method === 'POST') {
      const body = (await request.json()) as { events: Array<{ type: string }>; expectedNextSeq?: number }
      const row = this.sql.exec('SELECT next_seq FROM sessions WHERE id = ?', id).toArray()[0] as { next_seq: number } | undefined
      const current = row?.next_seq ?? 0
      if (body.expectedNextSeq !== undefined && body.expectedNextSeq !== current) return json({ error: 'seq-conflict', nextSeq: current }, 409)
      let seq = current
      for (const event of body.events) {
        this.sql.exec('INSERT OR IGNORE INTO events (session_id, seq, type, body) VALUES (?, ?, ?, ?)', id, seq, event.type, JSON.stringify(event))
        seq++
      }
      this.sql.exec('UPDATE sessions SET next_seq = ?, updated_at = ? WHERE id = ?', seq, Date.now(), id)
      return json({ nextSeq: seq })
    }

    if (tail === 'events' && request.method === 'GET') {
      const from = Number(url.searchParams.get('from') ?? '0')
      const limit = Math.min(Number(url.searchParams.get('limit') ?? '500'), 2000)
      const rows = this.sql.exec('SELECT seq, body FROM events WHERE session_id = ? AND seq >= ? ORDER BY seq LIMIT ?', id, from, limit).toArray() as Array<{ seq: number; body: string }>
      const next = rows.length ? rows[rows.length - 1].seq + 1 : from
      return json({ events: rows.map((r) => ({ seq: r.seq, event: JSON.parse(r.body) })), nextSeq: next })
    }

    return json({ error: 'not found' }, 404)
  }
}
