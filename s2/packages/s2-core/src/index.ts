/**
 * Shared HTTP client for the S2 runtime: the container-side providers talk to
 * the Cloudflare Worker/DO over this one client. No Node built-ins; fetch only.
 * @module @tokenaissance/dsh-s2-core
 */

export interface S2ClientConfig {
  /** Worker base URL, e.g. https://<user>.app.example */
  endpoint: string
  /** Bearer token minted by the Worker for this container */
  token?: string
  /** Per-request timeout in ms (default 30_000) */
  timeoutMs?: number
}

export interface StoredEvent {
  seq: number
  event: unknown
}

export class S2Error extends Error {
  constructor(readonly code: string, message: string, readonly status?: number) {
    super(message)
  }
}

export class S2Client {
  constructor(private readonly config: S2ClientConfig) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(new URL(path, this.config.endpoint), {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 30_000),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new S2Error(`http-${res.status}`, body || res.statusText, res.status)
    }
    return (await res.json()) as T
  }

  // ---- session events (DO SQLite) ----
  async appendEvents(sessionId: string, events: unknown[], expectedNextSeq?: number): Promise<{ nextSeq: number }> {
    return this.request(`/v1/sessions/${encodeURIComponent(sessionId)}/events`, {
      method: 'POST',
      body: JSON.stringify({ events, expectedNextSeq }),
    })
  }

  async readEvents(sessionId: string, fromSeq: number, limit: number): Promise<{ events: StoredEvent[]; nextSeq: number }> {
    const q = new URLSearchParams({ from: String(fromSeq), limit: String(limit) })
    return this.request(`/v1/sessions/${encodeURIComponent(sessionId)}/events?${q}`)
  }

  async statSession(sessionId: string): Promise<{ header: unknown; nextSeq: number; formatVersion: number } | null> {
    return this.request(`/v1/sessions/${encodeURIComponent(sessionId)}`)
  }

  async listSessions(): Promise<{ sessions: Array<{ id: string; header: unknown; nextSeq: number }> }> {
    return this.request(`/v1/sessions`)
  }

  // ---- blobs (R2) ----
  async putBlob(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    await this.request(`/v1/blobs/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: bytes as BodyInit,
      headers: { 'content-type': contentType },
    })
  }

  async getBlob(key: string): Promise<Uint8Array> {
    const res = await fetch(new URL(`/v1/blobs/${encodeURIComponent(key)}`, this.config.endpoint), {
      headers: this.config.token ? { authorization: `Bearer ${this.config.token}` } : {},
    })
    if (!res.ok) throw new S2Error(`http-${res.status}`, res.statusText, res.status)
    return new Uint8Array(await res.arrayBuffer())
  }

  // ---- credentials (Worker Secrets / KV) ----
  async getCredential(key: string): Promise<string | undefined> {
    const res = await this.request<{ value?: string }>(`/v1/credentials/${encodeURIComponent(key)}`)
    return res.value
  }

  async setCredential(key: string, value: string): Promise<void> {
    await this.request(`/v1/credentials/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ value }) })
  }
}
