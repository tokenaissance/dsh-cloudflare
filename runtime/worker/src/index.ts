/**
 * dsh-cloudflare Worker.
 *
 *   <handle>.<BASE_DOMAIN>  -> WorkspaceDO -> container: dsh --profile web
 *   <BASE_DOMAIN>/v1/*      -> provider API (SessionDO SQLite, R2 blobs)
 *   <BASE_DOMAIN>/version   -> runtime version metadata
 *   anything else           -> minimal landing page
 *
 * Security invariants:
 * - `/v1/*` is NEVER routed on `<handle>.<BASE_DOMAIN>` (prevents tenant-origin
 *   scripts from calling privileged provider APIs).
 * - Auth/Access headers are stripped before forwarding into `WorkspaceDO`.
 * - Storage keys reject traversal (`..`), slashes where forbidden, control chars,
 *   and malformed percent-encoding with 400 (never 500).
 * - Single-shot R2 PUT enforces strict integer Content-Length (<= 25 MiB) via
 *   a streaming byte-counter into FixedLengthStream; larger blobs use multipart.
 * - Raw request headers are never forwarded to R2 httpMetadata; GET always sets
 *   nosniff, attachment disposition, and a strict CSP.
 */
import { WorkerEntrypoint } from 'cloudflare:workers'
import { AccessUpstreamError, accessUser, verifyServiceToken } from './access'
import type { Env } from './env'

export { SessionDO } from './session-do'
export { WorkspaceDO } from './workspace-do'
export type { Env }

const MAX_SINGLE_BLOB_BYTES = 25 * 1024 * 1024
const MAX_MULTIPART_PART_BYTES = 16 * 1024 * 1024
const MAX_R2_KEY_BYTES = 1024
const RFC1123_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const SAFE_KEY_SEGMENT_RE = /^[A-Za-z0-9._:@-]+$/
const SAFE_CONTENT_TYPE_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/
const UNSAFE_CONTENT_TYPES = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/javascript', 'application/javascript'])
const DIGITS_RE = /^\d+$/

const STRIP_TO_CONTAINER = [
  'cookie',
  'authorization',
  'proxy-authorization',
  'cf-access-jwt-assertion',
  'cf-access-authenticated-user-email',
  'cf-access-client-id',
  'cf-access-client-secret',
  'x-dev-user',
  'x-dsh-handle',
  'x-dsh-owner',
  'x-dsh-user',
] as const

function handleOf(host: string, base: string): string | null {
  const h = host.toLowerCase()
  const b = base.toLowerCase()
  if (!b || !h.endsWith('.' + b)) return null
  const handle = h.slice(0, -(b.length + 1))
  return RFC1123_LABEL_RE.test(handle) ? handle : null
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function safeContentType(raw: string | null): string {
  const base = raw?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!base || !SAFE_CONTENT_TYPE_RE.test(base) || UNSAFE_CONTENT_TYPES.has(base)) {
    return 'application/octet-stream'
  }
  return base
}

/** Validate and normalize decoded storage key segments (fail-closed on traversal or malformed %). */
function safeStorageKey(rawSegments: string[], allowSlashes: boolean, maxBytes: number): string | null {
  if (rawSegments.length === 0) return null
  if (!allowSlashes && rawSegments.length !== 1) return null
  const decodedParts: string[] = []
  for (const raw of rawSegments) {
    let decoded: string
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      return null
    }
    const subParts = allowSlashes ? decoded.split('/') : [decoded]
    for (const seg of subParts) {
      if (!seg || seg === '.' || seg === '..' || !SAFE_KEY_SEGMENT_RE.test(seg)) return null
      decodedParts.push(seg)
    }
  }
  const joined = decodedParts.join('/')
  if (!joined || new TextEncoder().encode(joined).byteLength > maxBytes) return null
  return joined
}

function parseByteRange(header: string | null, totalSize?: number): { offset: number; length: number } | 'invalid' | undefined {
  if (!header) return undefined
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m) return 'invalid'
  const [, startStr, endStr] = m
  if (!startStr && !endStr) return 'invalid'
  if (startStr && !endStr) {
    const start = Number(startStr)
    if (!Number.isSafeInteger(start) || start < 0) return 'invalid'
    if (totalSize !== undefined && start >= totalSize) return 'invalid'
    return totalSize !== undefined ? { offset: start, length: totalSize - start } : { offset: start, length: Number.MAX_SAFE_INTEGER }
  }
  if (!startStr && endStr) {
    const suffix = Number(endStr)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid'
    if (totalSize === undefined) return 'invalid'
    const length = Math.min(suffix, totalSize)
    return { offset: totalSize - length, length }
  }
  const start = Number(startStr)
  const end = Number(endStr)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return 'invalid'
  if (totalSize !== undefined && start >= totalSize) return 'invalid'
  const clampedEnd = totalSize !== undefined ? Math.min(end, totalSize - 1) : end
  return { offset: start, length: clampedEnd - start + 1 }
}

function methodNotAllowed(allow: string): Response {
  return new Response('method not allowed', { status: 405, headers: { allow } })
}

function requiredScopeFor(scope: string | undefined): string | undefined {
  if (scope === 'sessions') return 'sessions:rw'
  if (scope === 'blobs') return 'blobs:rw'
  if (scope === 'storage') return 'storage:rw'
  if (scope === 'credentials') return 'credentials:rw'
  return undefined
}

async function writeBoundedStream(
  request: Request,
  maxBytes: number,
  sink: (body: ReadableStream<Uint8Array> | Uint8Array, byteLength: number) => Promise<Response>,
): Promise<Response> {
  const clHeader = request.headers.get('content-length')
  if (!clHeader || !DIGITS_RE.test(clHeader)) {
    return new Response('content-length required', { status: 411 })
  }
  const declaredLen = Number(clHeader)
  if (!Number.isSafeInteger(declaredLen) || declaredLen < 0) {
    return new Response('invalid content-length', { status: 400 })
  }
  if (declaredLen > maxBytes) {
    return new Response('blob too large', { status: 413 })
  }
  if (!request.body) {
    if (declaredLen !== 0) return new Response('empty body', { status: 400 })
    return sink(new Uint8Array(0), 0)
  }
  let seen = 0
  let limitError: 'too-large' | 'mismatch' | null = null
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength
      if (seen > maxBytes || seen > declaredLen) {
        limitError = seen > maxBytes ? 'too-large' : 'mismatch'
        controller.error(new RangeError(limitError))
        return
      }
      controller.enqueue(chunk)
    },
    flush(controller) {
      if (seen !== declaredLen) {
        limitError = 'mismatch'
        controller.error(new RangeError('length-mismatch'))
      }
    },
  })
  const fixed = new FixedLengthStream(declaredLen)
  const pipePromise = request.body.pipeThrough(limiter).pipeTo(fixed.writable)
  const sinkPromise = sink(fixed.readable, declaredLen)
  try {
    // If the sink resolves early with 412 (e.g., R2 onlyIf: etagDoesNotMatch:'*' short-circuit),
    // do not deadlock waiting on an unconsumed stream.
    const winner = await Promise.race([
      sinkPromise.then((res) => ({ kind: 'sink' as const, res })),
      pipePromise.then(() => ({ kind: 'pipe' as const })),
    ])
    if (winner.kind === 'sink') {
      if (winner.res.status === 412) {
        void fixed.readable.cancel().catch(() => {})
        void pipePromise.catch(() => {})
        return winner.res
      }
      await pipePromise
      return winner.res
    }
    return await sinkPromise
  } catch (err) {
    void fixed.readable.cancel().catch(() => {})
    void pipePromise.catch(() => {})
    await sinkPromise.catch(() => {})
    if (limitError === 'too-large') return new Response('blob too large', { status: 413 })
    if (limitError === 'mismatch') return new Response('content-length mismatch', { status: 400 })
    throw err
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    let access: string | null
    try {
      access = await accessUser(request, env)
    } catch (err) {
      const msg = err instanceof AccessUpstreamError ? err.message : 'authentication unavailable'
      const status = err instanceof AccessUpstreamError ? err.status : 503
      return new Response(msg, { status })
    }
    if (!access) return new Response('unauthenticated', { status: 401 })
    if (!env.OWNER_EMAIL || !env.WORKSPACE_HANDLE) return new Response('owner configuration is required', { status: 503 })
    const owner = env.OWNER_EMAIL.toLowerCase()
    if (access.toLowerCase() !== owner) return new Response('forbidden', { status: 403 })

    const url = new URL(request.url)
    const hostname = url.hostname.toLowerCase()
    const base = env.BASE_DOMAIN.toLowerCase()

    // Check tenant handle FIRST so <handle>.<BASE_DOMAIN>/v1/* NEVER reaches the provider API.
    const handle = handleOf(hostname, base)
    if (handle) {
      if (handle !== env.WORKSPACE_HANDLE.toLowerCase()) return new Response('forbidden', { status: 403 })
      const forwarded = new Request(request)
      for (const h of STRIP_TO_CONTAINER) forwarded.headers.delete(h)
      forwarded.headers.set('x-dsh-handle', handle)
      forwarded.headers.set('x-dsh-owner', owner)
      const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(`ws:${owner}`))
      return stub.fetch(forwarded)
    }

    if (url.pathname === '/version' && request.method === 'GET') {
      return Response.json({ version: env.APP_VERSION ?? 'dev' }, { headers: { 'cache-control': 'no-store' } })
    }

    const isApiHost = hostname === base || hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
    if (url.pathname.startsWith('/v1/') && isApiHost) {
      return api(request, env, owner)
    }

    return new Response(
      `<!doctype html><html><head><meta charset="utf-8"><title>dsh-cloudflare</title></head><body style="font-family:system-ui">
        <h1>dsh-cloudflare</h1>
        <p>Sign in and open <code>https://&lt;your-handle&gt;.${escapeHtml(env.BASE_DOMAIN)}</code>.</p>
      </body></html>`,
      { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'", 'x-content-type-options': 'nosniff' } },
    )
  },
}

/** The container-only route to the provider API. */
export class InternalAPI extends WorkerEntrypoint<Env, { owner: string; containerId?: string }> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/v1/')) return new Response('not found', { status: 404 })
    const scope = url.pathname.split('/').filter(Boolean)[1]
    const claims = await verifyServiceToken(request, this.env, {
      expectedOwner: this.ctx.props.owner,
      expectedContainerId: this.ctx.props.containerId,
      requiredScope: requiredScopeFor(scope),
    })
    if (!claims || claims.sub !== this.env.OWNER_EMAIL?.toLowerCase()) {
      return new Response('forbidden', { status: 403 })
    }
    return api(request, this.env, claims.sub)
  }
}

/** Provider-facing API: sessions/storage/credentials (SessionDO), blobs (R2). */
async function api(request: Request, env: Env, user: string): Promise<Response> {
  const url = new URL(request.url)
  const parts = url.pathname.split('/').filter(Boolean) // v1, sessions|storage|credentials|blobs, ...
  const scope = parts[1]

  if (scope === 'sessions' || scope === 'storage' || scope === 'credentials') {
    const stub = env.SESSION.get(env.SESSION.idFromName(`sessions:${user}`))
    const forwarded = new Request(request)
    forwarded.headers.set('x-dsh-user', user)
    return stub.fetch(forwarded)
  }

  if (scope === 'blobs') {
    const safeKey = safeStorageKey(parts.slice(2), true, MAX_R2_KEY_BYTES)
    if (!safeKey) return new Response('invalid blob key', { status: 400 })
    const key = `u/${encodeURIComponent(user)}/${safeKey}`
    const uploadId = url.searchParams.get('uploadId')

    if (request.method === 'POST' && url.searchParams.get('uploads') === '1') {
      const contentType = safeContentType(request.headers.get('content-type'))
      const mp = await env.BLOBS.createMultipartUpload(key, { httpMetadata: { contentType } })
      return Response.json({ uploadId: mp.uploadId }, { headers: { 'cache-control': 'no-store' } })
    }

    if (request.method === 'POST' && uploadId && url.searchParams.get('complete') === '1') {
      let body: { parts?: Array<{ partNumber?: unknown; etag?: unknown }> }
      try {
        body = (await request.json()) as { parts?: Array<{ partNumber?: unknown; etag?: unknown }> }
      } catch {
        return new Response('invalid json', { status: 400 })
      }
      if (!Array.isArray(body.parts) || body.parts.length === 0 || body.parts.length > 10_000) {
        return new Response('invalid parts', { status: 400 })
      }
      const partsList: R2UploadedPart[] = []
      for (const p of body.parts) {
        if (typeof p?.partNumber !== 'number' || !Number.isSafeInteger(p.partNumber) || p.partNumber < 1 || p.partNumber > 10_000 || typeof p.etag !== 'string' || !p.etag) {
          return new Response('invalid part entry', { status: 400 })
        }
        partsList.push({ partNumber: p.partNumber, etag: p.etag })
      }
      partsList.sort((a, b) => a.partNumber - b.partNumber)
      const mp = env.BLOBS.resumeMultipartUpload(key, uploadId)
      await mp.complete(partsList)
      return new Response(null, { status: 204 })
    }

    if (request.method === 'PUT' && uploadId) {
      const partStr = url.searchParams.get('partNumber')
      if (!partStr || !DIGITS_RE.test(partStr)) return new Response('invalid partNumber', { status: 400 })
      const partNumber = Number(partStr)
      if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
        return new Response('invalid partNumber', { status: 400 })
      }
      const mp = env.BLOBS.resumeMultipartUpload(key, uploadId)
      return writeBoundedStream(request, MAX_MULTIPART_PART_BYTES, async (stream) => {
        const uploaded = await mp.uploadPart(partNumber, stream)
        return Response.json({ partNumber: uploaded.partNumber, etag: uploaded.etag })
      })
    }

    if (request.method === 'DELETE' && uploadId) {
      const mp = env.BLOBS.resumeMultipartUpload(key, uploadId)
      await mp.abort()
      return new Response(null, { status: 204 })
    }

    if (request.method === 'HEAD') {
      const head = await env.BLOBS.head(key)
      if (!head) return new Response(null, { status: 404 })
      return new Response(null, {
        status: 200,
        headers: {
          'content-length': String(head.size),
          'content-type': safeContentType(head.httpMetadata?.contentType ?? null),
          etag: head.httpEtag,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
        },
      })
    }

    if (request.method === 'PUT') {
      const contentType = safeContentType(request.headers.get('content-type'))
      const onlyIfNoneMatch = request.headers.get('if-none-match') === '*'
      return writeBoundedStream(request, MAX_SINGLE_BLOB_BYTES, async (stream, byteLength) => {
        const payload = byteLength === 0 ? new Uint8Array(0) : stream
        const result = await env.BLOBS.put(key, payload, {
          httpMetadata: { contentType },
          ...(onlyIfNoneMatch ? { onlyIf: { etagDoesNotMatch: '*' } } : {}),
        })
        if (result === null) return new Response(null, { status: 412 })
        return new Response(null, { status: 204, headers: { etag: result.httpEtag } })
      })
    }

    if (request.method === 'GET') {
      const rangeHeader = request.headers.get('range')
      if (rangeHeader) {
        const head = await env.BLOBS.head(key)
        if (!head) return new Response('not found', { status: 404 })
        const parsed = parseByteRange(rangeHeader, head.size)
        if (parsed === 'invalid' || !parsed) {
          return new Response('range not satisfiable', { status: 416, headers: { 'content-range': `bytes */${head.size}` } })
        }
        const obj = await env.BLOBS.get(key, { range: parsed })
        if (!obj || !('body' in obj)) return new Response('not found', { status: 404 })
        const end = parsed.offset + parsed.length - 1
        return new Response(obj.body, {
          status: 206,
          headers: {
            'content-type': safeContentType(obj.httpMetadata?.contentType ?? null),
            'content-length': String(parsed.length),
            'content-range': `bytes ${parsed.offset}-${end}/${head.size}`,
            'accept-ranges': 'bytes',
            etag: obj.httpEtag,
            'x-content-type-options': 'nosniff',
            'content-disposition': 'attachment',
            'content-security-policy': "default-src 'none'; sandbox",
            'cache-control': 'private, no-store',
          },
        })
      }
      const obj = await env.BLOBS.get(key)
      if (!obj) return new Response('not found', { status: 404 })
      return new Response(obj.body, {
        status: 200,
        headers: {
          'content-type': safeContentType(obj.httpMetadata?.contentType ?? null),
          'content-length': String(obj.size),
          'accept-ranges': 'bytes',
          etag: obj.httpEtag,
          'x-content-type-options': 'nosniff',
          'content-disposition': 'attachment',
          'content-security-policy': "default-src 'none'; sandbox",
          'cache-control': 'private, no-store',
        },
      })
    }

    if (request.method === 'DELETE') {
      await env.BLOBS.delete(key)
      return new Response(null, { status: 204 })
    }

    return methodNotAllowed('GET, HEAD, PUT, POST, DELETE')
  }

  return new Response('not found', { status: 404 })
}
