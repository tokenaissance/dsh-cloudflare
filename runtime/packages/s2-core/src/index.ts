/** HTTP client for the Worker API. */
export interface S2ClientConfig { endpoint: string; token?: string; timeoutMs?: number }
export interface StoredEvent { seq: number; event: unknown }
export interface SessionRecord {
  id: string
  header: unknown
  nextSeq: number
  formatVersion: number
  revision: string
  inheritedEventCount: number
}
export class S2Error extends Error {
  constructor(readonly code: string, message: string, readonly status?: number) { super(message) }
}
export class S2Client {
  constructor(private readonly config: S2ClientConfig) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const signal = init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(this.config.timeoutMs ?? 30_000)])
      : AbortSignal.timeout(this.config.timeoutMs ?? 30_000)
    const res = await fetch(new URL(path, this.config.endpoint), {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}),
        ...(init.headers ?? {}),
      },
      signal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new S2Error(`http-${res.status}`, body || res.statusText, res.status)
    }
    if (res.status === 204) return undefined as T
    return await res.json() as T
  }

  async createSession(id: string, header: unknown, formatVersion: number, inheritedEventCount = 0, signal?: AbortSignal): Promise<void> {
    await this.request(`/v1/sessions/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ header, formatVersion, inheritedEventCount }), signal })
  }
  async acquireLease(id: string, owner: string, signal?: AbortSignal): Promise<{ epoch: number; nextSeq: number }> {
    return this.request(`/v1/sessions/${encodeURIComponent(id)}/lease`, { method: 'PUT', body: JSON.stringify({ owner }), signal })
  }
  async releaseLease(id: string, owner: string, epoch: number): Promise<void> {
    const query = new URLSearchParams({ owner, epoch: String(epoch) })
    await this.request(`/v1/sessions/${encodeURIComponent(id)}/lease?${query}`, { method: 'DELETE' })
  }
  async flushSession(id: string, owner: string, epoch: number, signal?: AbortSignal): Promise<void> {
    await this.request(`/v1/sessions/${encodeURIComponent(id)}/flush`, { method: 'POST', body: JSON.stringify({ owner, epoch }), signal })
  }
  async appendEvents(id: string, events: readonly unknown[], expectedNextSeq: number, owner: string, epoch: number, signal?: AbortSignal): Promise<{ nextSeq: number }> {
    return this.request(`/v1/sessions/${encodeURIComponent(id)}/events`, { method: 'POST', body: JSON.stringify({ events, expectedNextSeq, owner, epoch }), signal })
  }
  async readEvents(id: string, fromSeq: number, limit: number, signal?: AbortSignal): Promise<{ events: StoredEvent[]; nextSeq: number }> {
    const q = new URLSearchParams({ from: String(fromSeq), limit: String(limit) })
    return this.request(`/v1/sessions/${encodeURIComponent(id)}/events?${q}`, { signal })
  }
  async statSession(id: string, signal?: AbortSignal): Promise<SessionRecord | null> {
    try { return await this.request(`/v1/sessions/${encodeURIComponent(id)}`, { signal }) }
    catch (error) { if (error instanceof S2Error && error.status === 404) return null; throw error }
  }
  async listSessions(signal?: AbortSignal): Promise<{ sessions: SessionRecord[] }> {
    return this.request('/v1/sessions', { signal })
  }
  async putBlob(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    await this.request(`/v1/blobs/${encodeURIComponent(key)}`, { method: 'PUT', body: bytes as BodyInit, headers: { 'content-type': contentType } })
  }
  async getBlob(key: string): Promise<Uint8Array> {
    const res = await fetch(new URL(`/v1/blobs/${encodeURIComponent(key)}`, this.config.endpoint), { headers: this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}, signal: AbortSignal.timeout(this.config.timeoutMs ?? 30_000) })
    if (!res.ok) throw new S2Error(`http-${res.status}`, res.statusText, res.status)
    return new Uint8Array(await res.arrayBuffer())
  }
  async getCredential(key: string): Promise<string | undefined> {
    try { return (await this.request<{ value?: string }>(`/v1/credentials/${encodeURIComponent(key)}`)).value }
    catch (error) { if (error instanceof S2Error && error.status === 404) return undefined; throw error }
  }
  async setCredential(key: string, value: string): Promise<void> {
    await this.request(`/v1/credentials/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ value }) })
  }
}
