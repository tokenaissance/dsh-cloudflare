/**
 * HTTP client for the Worker / SessionDO / R2 provider API (v2-compatible).
 *
 * Fixes:
 * - Preserves endpoint path prefix when joining relative `/v1/...` paths.
 * - Uses `new Headers(init.headers)` so Headers instances / tuples aren't dropped.
 * - Omits `content-type: application/json` on bodyless GET/HEAD/DELETE requests.
 * - Parses structured `{ error }` JSON error codes into `S2Error.errorCode`.
 * - Propagates `AbortSignal` across every method.
 * - Adds HEAD, Range GET, multipart R2 upload, atomic create+lease/fork,
 *   dedicated lease renewal, deletion reservations, streaming JSONL export,
 *   storage KV unit ops, and strongly consistent credential ref/record CAS ops.
 */
export interface S2ClientConfig {
  endpoint: string
  token?: string
  timeoutMs?: number
}

export interface StoredEvent {
  seq: number
  event: unknown
}

export interface SessionRecord {
  id: string
  header: unknown
  nextSeq: number
  formatVersion: number
  revision: string
  inheritedEventCount: number
  sizeBytes?: number
  chainDigest?: string
  title?: string
  cwd?: string
  parentSession?: string
  createdAt?: number
  updatedAt?: number
}

export interface ForkParentSource {
  sessionId: string
  endSeq: number
  continuation: readonly unknown[]
}

export interface StorageUnitSnapshot {
  version: number | null
  global: unknown
  tables: Record<string, Record<string, unknown>>
}

export interface StoredCredentialRecord {
  key: string
  kind: string
  version: number
  record: unknown
}

export interface BlobHeadInfo {
  size: number
  contentType: string
  etag: string | null
}

const DEFAULT_TIMEOUT_MS = 30_000
const MULTIPART_CHUNK_BYTES = 8 * 1024 * 1024 // Uniform 8 MiB parts (>= 5 MiB R2 requirement)

export class S2Error extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    readonly errorCode?: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'S2Error'
  }
}

function encodePathSegments(key: string): string {
  return key.split('/').filter((s) => s.length > 0).map((s) => encodeURIComponent(s)).join('/')
}

export class S2Client {
  private readonly baseUrl: string

  constructor(private readonly config: S2ClientConfig) {
    this.baseUrl = config.endpoint.replace(/\/+$/, '')
  }

  private urlFor(path: string): string {
    return `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`
  }

  private signalFor(callerSignal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
  }

  private buildHeaders(init: RequestInit, hasJsonBody: boolean): Headers {
    const headers = new Headers(init.headers)
    if (this.config.token && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${this.config.token}`)
    }
    if (hasJsonBody && !headers.has('content-type')) {
      headers.set('content-type', 'application/json')
    }
    return headers
  }

  private async toError(res: Response): Promise<S2Error> {
    const raw = await res.text().catch(() => '')
    let errorCode: string | undefined
    let detail: Record<string, unknown> | undefined
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        if (typeof parsed.error === 'string') errorCode = parsed.error
        detail = parsed
      } catch { /* plain text body */ }
    }
    return new S2Error(`http-${res.status}`, raw || res.statusText, res.status, errorCode, detail)
  }

  private async request<T>(path: string, init: RequestInit = {}, isJsonBody = false): Promise<T> {
    const res = await fetch(this.urlFor(path), {
      ...init,
      headers: this.buildHeaders(init, isJsonBody),
      signal: this.signalFor(init.signal ?? undefined),
    })
    if (!res.ok) throw await this.toError(res)
    if (res.status === 204) return undefined as T
    return await res.json() as T
  }

  private async requestRaw(path: string, init: RequestInit = {}, isJsonBody = false): Promise<Response> {
    const res = await fetch(this.urlFor(path), {
      ...init,
      headers: this.buildHeaders(init, isJsonBody),
      signal: this.signalFor(init.signal ?? undefined),
    })
    if (!res.ok) throw await this.toError(res)
    return res
  }

  // ---- Sessions ----

  async createSession(
    id: string,
    header: unknown,
    formatVersion: number,
    inheritedEventCount = 0,
    signal?: AbortSignal,
    options?: { owner?: string; parentSource?: ForkParentSource },
  ): Promise<{ id: string; session?: SessionRecord; epoch?: number; nextSeq?: number }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify({
          header,
          formatVersion,
          inheritedEventCount,
          ...(options?.owner ? { owner: options.owner } : {}),
          ...(options?.parentSource ? { parentSource: options.parentSource } : {}),
        }),
        signal,
      },
      true,
    )
  }

  async acquireLease(id: string, owner: string, signal?: AbortSignal): Promise<{ epoch: number; nextSeq: number; expiresAt?: number; session?: SessionRecord }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(id)}/lease`,
      { method: 'PUT', body: JSON.stringify({ owner }), signal },
      true,
    )
  }

  async renewLease(id: string, owner: string, epoch: number, signal?: AbortSignal): Promise<{ epoch: number; nextSeq: number; expiresAt: number }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(id)}/lease/renew`,
      { method: 'POST', body: JSON.stringify({ owner, epoch }), signal },
      true,
    )
  }

  async releaseLease(id: string, owner: string, epoch: number, signal?: AbortSignal): Promise<void> {
    const query = new URLSearchParams({ owner, epoch: String(epoch) })
    await this.request(`/v1/sessions/${encodeURIComponent(id)}/lease?${query}`, { method: 'DELETE', signal })
  }

  async flushSession(id: string, owner: string, epoch: number, signal?: AbortSignal): Promise<void> {
    await this.request(
      `/v1/sessions/${encodeURIComponent(id)}/flush`,
      { method: 'POST', body: JSON.stringify({ owner, epoch }), signal },
      true,
    )
  }

  async appendEvents(
    id: string,
    events: readonly unknown[],
    expectedNextSeq: number,
    owner: string,
    epoch: number,
    signal?: AbortSignal,
    batchSha256?: string,
  ): Promise<{ nextSeq: number; deduplicated?: boolean; revision?: string; chainDigest?: string }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(id)}/events`,
      {
        method: 'POST',
        body: JSON.stringify({
          events,
          expectedNextSeq,
          owner,
          epoch,
          ...(batchSha256 ? { batchSha256 } : {}),
        }),
        signal,
      },
      true,
    )
  }

  async readEvents(
    id: string,
    fromSeq: number,
    limit: number,
    signal?: AbortSignal,
    maxBytes?: number,
  ): Promise<{ events: StoredEvent[]; nextSeq: number; hasMore?: boolean }> {
    const q = new URLSearchParams({ from: String(fromSeq), limit: String(limit) })
    if (maxBytes !== undefined) q.set('maxBytes', String(maxBytes))
    return this.request(`/v1/sessions/${encodeURIComponent(id)}/events?${q}`, { signal })
  }

  async statSession(id: string, signal?: AbortSignal): Promise<SessionRecord | null> {
    try {
      return await this.request(`/v1/sessions/${encodeURIComponent(id)}`, { signal })
    } catch (error) {
      if (error instanceof S2Error && error.status === 404) return null
      throw error
    }
  }

  async listSessions(signal?: AbortSignal, options?: { afterId?: string; limit?: number; maxBytes?: number }): Promise<{ sessions: SessionRecord[]; nextCursor?: string | null; hasMore?: boolean }> {
    const q = new URLSearchParams()
    if (options?.afterId) q.set('afterId', options.afterId)
    if (options?.limit !== undefined) q.set('limit', String(options.limit))
    if (options?.maxBytes !== undefined) q.set('maxBytes', String(options.maxBytes))
    const qs = q.toString()
    return this.request(`/v1/sessions${qs ? `?${qs}` : ''}`, { signal })
  }

  async reserveSessionDeletion(id: string, owner: string, signal?: AbortSignal): Promise<{ epoch: number; expiresAt: number }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(id)}/deletion-reservation`,
      { method: 'POST', body: JSON.stringify({ owner }), signal },
      true,
    )
  }

  async releaseSessionDeletion(id: string, owner: string, epoch: number, signal?: AbortSignal): Promise<void> {
    const q = new URLSearchParams({ owner, epoch: String(epoch) })
    await this.request(`/v1/sessions/${encodeURIComponent(id)}/deletion-reservation?${q}`, { method: 'DELETE', signal })
  }

  async deleteSession(id: string, owner: string, epoch: number, signal?: AbortSignal): Promise<void> {
    const q = new URLSearchParams({ owner, epoch: String(epoch) })
    await this.request(`/v1/sessions/${encodeURIComponent(id)}?${q}`, { method: 'DELETE', signal })
  }

  async exportSessionJsonl(id: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const res = await this.requestRaw(`/v1/sessions/${encodeURIComponent(id)}/export.jsonl`, { signal })
    if (!res.body) throw new S2Error('empty-body', 'export stream body missing', res.status)
    return res.body
  }

  async verifySession(id: string, signal?: AbortSignal): Promise<{ ok: boolean; stale: number; discrepancies: string[] }> {
    return this.request(`/v1/sessions/${encodeURIComponent(id)}/verify`, { method: 'POST', signal })
  }

  async searchSessions(query: string, options?: { cwd?: string; limit?: number; signal?: AbortSignal }): Promise<{ sessions: SessionRecord[] }> {
    const q = new URLSearchParams({ q: query })
    if (options?.cwd) q.set('cwd', options.cwd)
    if (options?.limit !== undefined) q.set('limit', String(options.limit))
    return this.request(`/v1/sessions/search?${q}`, { signal: options?.signal })
  }

  // ---- Blobs (R2) ----

  async headBlob(key: string, signal?: AbortSignal): Promise<BlobHeadInfo | null> {
    const res = await fetch(this.urlFor(`/v1/blobs/${encodePathSegments(key)}`), {
      method: 'HEAD',
      headers: this.buildHeaders({}, false),
      signal: this.signalFor(signal),
    })
    if (res.status === 404) return null
    if (!res.ok) throw await this.toError(res)
    return {
      size: Number(res.headers.get('content-length') ?? '0'),
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      etag: res.headers.get('etag'),
    }
  }

  async putBlob(
    key: string,
    bytes: Uint8Array,
    contentType: string,
    options?: { ifNoneMatch?: boolean; signal?: AbortSignal },
  ): Promise<{ alreadyExists: boolean; etag: string | null }> {
    const headers: Record<string, string> = {
      'content-type': contentType,
      'content-length': String(bytes.byteLength),
    }
    if (options?.ifNoneMatch) headers['if-none-match'] = '*'
    const res = await fetch(this.urlFor(`/v1/blobs/${encodePathSegments(key)}`), {
      method: 'PUT',
      body: bytes as BodyInit,
      headers: this.buildHeaders({ headers }, false),
      signal: this.signalFor(options?.signal),
    })
    if (options?.ifNoneMatch && res.status === 412) {
      await res.body?.cancel().catch(() => {})
      return { alreadyExists: true, etag: null }
    }
    if (!res.ok) throw await this.toError(res)
    await res.body?.cancel().catch(() => {})
    return { alreadyExists: false, etag: res.headers.get('etag') }
  }

  async putBlobMultipart(
    key: string,
    bytes: Uint8Array,
    contentType: string,
    options?: { partBytes?: number; signal?: AbortSignal },
  ): Promise<void> {
    const encodedKey = encodePathSegments(key)
    const partBytes = Math.max(5 * 1024 * 1024, Math.min(16 * 1024 * 1024, options?.partBytes ?? MULTIPART_CHUNK_BYTES))
    if (bytes.byteLength <= partBytes) {
      await this.putBlob(key, bytes, contentType, { signal: options?.signal })
      return
    }
    const init = await this.request<{ uploadId: string }>(
      `/v1/blobs/${encodedKey}?uploads=1`,
      { method: 'POST', headers: { 'content-type': contentType }, signal: options?.signal },
    )
    const parts: Array<{ partNumber: number; etag: string }> = []
    try {
      let partNumber = 1
      for (let off = 0; off < bytes.byteLength; off += partBytes) {
        const chunk = bytes.subarray(off, Math.min(bytes.byteLength, off + partBytes))
        const uploaded = await this.request<{ partNumber: number; etag: string }>(
          `/v1/blobs/${encodedKey}?uploadId=${encodeURIComponent(init.uploadId)}&partNumber=${partNumber}`,
          {
            method: 'PUT',
            body: chunk as BodyInit,
            headers: { 'content-length': String(chunk.byteLength), 'content-type': 'application/octet-stream' },
            signal: options?.signal,
          },
        )
        parts.push(uploaded)
        partNumber++
      }
      await this.request(
        `/v1/blobs/${encodedKey}?uploadId=${encodeURIComponent(init.uploadId)}&complete=1`,
        { method: 'POST', body: JSON.stringify({ parts }), signal: options?.signal },
        true,
      )
    } catch (err) {
      await this.request(
        `/v1/blobs/${encodedKey}?uploadId=${encodeURIComponent(init.uploadId)}`,
        { method: 'DELETE' },
      ).catch(() => {})
      throw err
    }
  }

  async putBlobStream(
    key: string,
    chunks: AsyncIterable<Uint8Array>,
    contentType: string,
    options?: { partBytes?: number; signal?: AbortSignal },
  ): Promise<{ bytes: number }> {
    const encodedKey = encodePathSegments(key)
    const partBytes = Math.max(5 * 1024 * 1024, Math.min(16 * 1024 * 1024, options?.partBytes ?? MULTIPART_CHUNK_BYTES))
    let totalBytes = 0
    let buffer = new Uint8Array(0)
    let uploadId: string | undefined
    const parts: Array<{ partNumber: number; etag: string }> = []
    let partNumber = 1

    const ensureMultipart = async () => {
      if (uploadId) return uploadId
      const init = await this.request<{ uploadId: string }>(
        `/v1/blobs/${encodedKey}?uploads=1`,
        { method: 'POST', headers: { 'content-type': contentType }, signal: options?.signal },
      )
      uploadId = init.uploadId
      return uploadId
    }

    const uploadChunk = async (slice: Uint8Array) => {
      const id = await ensureMultipart()
      const uploaded = await this.request<{ partNumber: number; etag: string }>(
        `/v1/blobs/${encodedKey}?uploadId=${encodeURIComponent(id)}&partNumber=${partNumber}`,
        {
          method: 'PUT',
          body: slice as BodyInit,
          headers: { 'content-length': String(slice.byteLength), 'content-type': 'application/octet-stream' },
          signal: options?.signal,
        },
      )
      parts.push(uploaded)
      partNumber++
    }

    try {
      for await (const chunk of chunks) {
        options?.signal?.throwIfAborted()
        if (chunk.byteLength === 0) continue
        totalBytes += chunk.byteLength
        const combined = new Uint8Array(buffer.byteLength + chunk.byteLength)
        combined.set(buffer, 0)
        combined.set(chunk, buffer.byteLength)
        buffer = combined
        while (buffer.byteLength >= partBytes) {
          const part = buffer.subarray(0, partBytes)
          await uploadChunk(part)
          buffer = buffer.slice(partBytes)
        }
      }
      if (!uploadId) {
        await this.putBlob(key, buffer, contentType, { signal: options?.signal })
      } else {
        if (buffer.byteLength > 0) await uploadChunk(buffer)
        await this.request(
          `/v1/blobs/${encodedKey}?uploadId=${encodeURIComponent(uploadId)}&complete=1`,
          { method: 'POST', body: JSON.stringify({ parts }), signal: options?.signal },
          true,
        )
      }
      return { bytes: totalBytes }
    } catch (err) {
      if (uploadId) {
        await this.request(
          `/v1/blobs/${encodedKey}?uploadId=${encodeURIComponent(uploadId)}`,
          { method: 'DELETE' },
        ).catch(() => {})
      }
      throw err
    }
  }

  async getBlob(key: string, signal?: AbortSignal): Promise<Uint8Array> {
    const res = await this.requestRaw(`/v1/blobs/${encodePathSegments(key)}`, { signal })
    return new Uint8Array(await res.arrayBuffer())
  }

  async getBlobStream(key: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const res = await this.requestRaw(`/v1/blobs/${encodePathSegments(key)}`, { signal })
    if (!res.body) throw new S2Error('empty-body', 'blob stream body missing', res.status)
    return res.body
  }

  async getBlobRange(key: string, start: number, end: number, signal?: AbortSignal): Promise<Uint8Array> {
    const res = await this.requestRaw(`/v1/blobs/${encodePathSegments(key)}`, {
      headers: { range: `bytes=${start}-${end}` },
      signal,
    })
    return new Uint8Array(await res.arrayBuffer())
  }

  async deleteBlob(key: string, signal?: AbortSignal): Promise<void> {
    await this.request(`/v1/blobs/${encodePathSegments(key)}`, { method: 'DELETE', signal })
  }

  // ---- Storage KV (SessionDO SQLite) ----

  async loadStorageUnit(unit: string, version?: number, compatibleVersions?: readonly number[], signal?: AbortSignal): Promise<StorageUnitSnapshot> {
    const q = new URLSearchParams()
    if (version !== undefined) q.set('version', String(version))
    if (compatibleVersions && compatibleVersions.length > 0) q.set('compatible', compatibleVersions.join(','))
    const qs = q.toString()
    return this.request(`/v1/storage/${encodeURIComponent(unit)}${qs ? `?${qs}` : ''}`, { signal })
  }

  async putStorageRecord(unit: string, table: string, key: string, value: unknown, version: number, signal?: AbortSignal): Promise<void> {
    await this.request(
      `/v1/storage/${encodeURIComponent(unit)}/records/${encodeURIComponent(table)}/${encodeURIComponent(key)}`,
      { method: 'PUT', body: JSON.stringify({ version, value }), signal },
      true,
    )
  }

  async deleteStorageRecord(unit: string, table: string, key: string, version?: number, signal?: AbortSignal): Promise<void> {
    const qs = version !== undefined ? `?version=${version}` : ''
    await this.request(
      `/v1/storage/${encodeURIComponent(unit)}/records/${encodeURIComponent(table)}/${encodeURIComponent(key)}${qs}`,
      { method: 'DELETE', signal },
    )
  }

  async deleteStorageRecords(unit: string, table: string, keys: readonly string[], version?: number, signal?: AbortSignal): Promise<void> {
    await this.request(
      `/v1/storage/${encodeURIComponent(unit)}/records/${encodeURIComponent(table)}/delete-batch`,
      { method: 'POST', body: JSON.stringify({ keys, ...(version !== undefined ? { version } : {}) }), signal },
      true,
    )
  }

  async setStorageGlobal(unit: string, value: unknown, version: number, signal?: AbortSignal): Promise<void> {
    await this.request(
      `/v1/storage/${encodeURIComponent(unit)}/global`,
      { method: 'PUT', body: JSON.stringify({ version, value }), signal },
      true,
    )
  }

  // ---- Credentials (strongly consistent SessionDO SQLite) ----

  async getCredential(key: string, signal?: AbortSignal): Promise<string | undefined> {
    try {
      return (await this.request<{ value?: string }>(`/v1/credentials/refs/${encodeURIComponent(key)}`, { signal })).value
    } catch (error) {
      if (error instanceof S2Error && error.status === 404) return undefined
      throw error
    }
  }

  async setCredential(key: string, value: string, signal?: AbortSignal): Promise<void> {
    await this.request(
      `/v1/credentials/refs/${encodeURIComponent(key)}`,
      { method: 'PUT', body: JSON.stringify({ value }), signal },
      true,
    )
  }

  async deleteCredential(key: string, signal?: AbortSignal): Promise<void> {
    await this.request(`/v1/credentials/refs/${encodeURIComponent(key)}`, { method: 'DELETE', signal })
  }

  async listCredentialRecords(signal?: AbortSignal): Promise<Array<{ key: string; kind: string }>> {
    const res = await this.request<{ records: Array<{ key: string; kind: string }> }>('/v1/credentials/records', { signal })
    return res.records
  }

  async getCredentialRecord(scope: string, id: string, signal?: AbortSignal): Promise<StoredCredentialRecord | undefined> {
    try {
      return await this.request<StoredCredentialRecord>(
        `/v1/credentials/records/${encodeURIComponent(scope)}/${encodeURIComponent(id)}`,
        { signal },
      )
    } catch (error) {
      if (error instanceof S2Error && error.status === 404) return undefined
      throw error
    }
  }

  async putCredentialRecord(
    scope: string,
    id: string,
    record: unknown,
    expectedVersion?: number,
    signal?: AbortSignal,
  ): Promise<{ key: string; kind: string; version: number }> {
    return this.request(
      `/v1/credentials/records/${encodeURIComponent(scope)}/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify({ record, ...(expectedVersion !== undefined ? { expectedVersion } : {}) }),
        signal,
      },
      true,
    )
  }

  async deleteCredentialRecord(scope: string, id: string, expectedVersion?: number, signal?: AbortSignal): Promise<void> {
    const qs = expectedVersion !== undefined ? `?expectedVersion=${expectedVersion}` : ''
    await this.request(
      `/v1/credentials/records/${encodeURIComponent(scope)}/${encodeURIComponent(id)}${qs}`,
      { method: 'DELETE', signal },
    )
  }
}
