/**
 * Cloudflare Access JWT verification and scoped v2 service tokens.
 *
 * Security & performance properties:
 * - Access JWT: enforces alg=RS256, kty=RSA, strict 3-part base64url syntax,
 *   exp/nbf/iss/aud/email claims, single-flight JWKS refresh with CryptoKey
 *   caching (0 warm importKey calls), and rate-limited refresh on unknown kid
 *   (fixes 5-minute rotation outages while blocking unknown-kid DoS).
 * - Service tokens: v2.<b64url(claims)>.<b64url(HMAC-SHA256("v2." + payload))>
 *   with exp, iat, jti, container instance id (cid), key id (kid), and scopes.
 *   Verified via WebCrypto subtle.verify (constant-time) with cached HMAC
 *   CryptoKeys (max 2 slots: current + previous secret for rotation).
 */
import type { Env } from './env'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const B64URL_RE = /^[A-Za-z0-9_-]+$/
const TEAM_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
const JWKS_TTL_MS = 5 * 60_000
const JWKS_REFRESH_COOLDOWN_MS = 15_000
const JWKS_FETCH_TIMEOUT_MS = 5_000
const MAX_CACHED_KEYS_PER_TEAM = 16
const MAX_CACHED_TEAMS = 4
const MAX_CLOCK_SKEW_SECONDS = 60
const DEFAULT_SERVICE_TOKEN_TTL_SECONDS = 3600

export const DEFAULT_CONTAINER_SCOPES = ['sessions:rw', 'blobs:rw', 'storage:rw', 'credentials:rw'] as const

/** Thrown when Access auth cannot be evaluated due to JWKS outage or partial config. */
export class AccessUpstreamError extends Error {
  constructor(message: string, readonly status = 503) {
    super(message)
    this.name = 'AccessUpstreamError'
  }
}

interface Claims {
  aud?: unknown
  iss?: unknown
  exp?: unknown
  nbf?: unknown
  email?: unknown
}

interface Jwk {
  kid?: unknown
  kty?: unknown
  n?: unknown
  e?: unknown
  use?: unknown
}

interface TeamKeyCache {
  at: number
  lastRefreshAttempt: number
  keys: Map<string, CryptoKey>
  inflight?: Promise<void>
}

export interface ServiceTokenClaims {
  sub: string
  cid: string
  kid: string
  iat: number
  exp: number
  jti: string
  scopes: readonly string[]
}

const certsCache = new Map<string, TeamKeyCache>()
const hmacKeyCache = new Map<string, CryptoKey>()

const authMetrics = {
  rsaImportCalls: 0,
  hmacImportCalls: 0,
  jwksFetchCount: 0,
}

export function getAuthMetrics() {
  return { ...authMetrics }
}

export function resetAuthMetrics(): void {
  authMetrics.rsaImportCalls = 0
  authMetrics.hmacImportCalls = 0
  authMetrics.jwksFetchCount = 0
}

export function b64urlEncode(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function b64urlDecode(value: string): Uint8Array | null {
  if (!value || !B64URL_RE.test(value) || value.length % 4 === 1) return null
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  try {
    const raw = atob(padded)
    const out = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

function getTeamEntry(team: string): TeamKeyCache {
  let entry = certsCache.get(team)
  if (!entry) {
    if (certsCache.size >= MAX_CACHED_TEAMS) {
      const oldest = certsCache.keys().next().value
      if (oldest !== undefined) certsCache.delete(oldest)
    }
    entry = { at: 0, lastRefreshAttempt: 0, keys: new Map() }
    certsCache.set(team, entry)
  }
  return entry
}

async function refreshTeamKeys(team: string, entry: TeamKeyCache): Promise<void> {
  if (entry.inflight) return entry.inflight
  const run = async () => {
    entry.lastRefreshAttempt = Date.now()
    authMetrics.jwksFetchCount++
    const res = await fetch(`https://${team}/cdn-cgi/access/certs`, {
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) throw new AccessUpstreamError(`access certs ${res.status}`, 503)
    const body = (await res.json()) as { keys?: Jwk[] }
    const imported = new Map<string, CryptoKey>()
    for (const jwk of body.keys ?? []) {
      if (imported.size >= MAX_CACHED_KEYS_PER_TEAM) break
      if (jwk.kty !== 'RSA') continue
      if (jwk.use !== undefined && jwk.use !== 'sig') continue
      if (typeof jwk.kid !== 'string' || jwk.kid.length === 0 || jwk.kid.length > 128) continue
      if (typeof jwk.n !== 'string' || typeof jwk.e !== 'string') continue
      authMetrics.rsaImportCalls++
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: 'RSA', n: jwk.n, e: jwk.e },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      )
      imported.set(jwk.kid, key)
    }
    entry.keys = imported
    entry.at = Date.now()
  }
  entry.inflight = run().finally(() => { entry.inflight = undefined })
  return entry.inflight
}

async function resolveAccessKey(team: string, kid: string): Promise<CryptoKey | null> {
  const entry = getTeamEntry(team)
  const now = Date.now()
  if (entry.keys.size === 0 || now - entry.at >= JWKS_TTL_MS) {
    try {
      await refreshTeamKeys(team, entry)
    } catch (err) {
      if (entry.keys.size === 0) {
        throw err instanceof AccessUpstreamError ? err : new AccessUpstreamError('access certs unavailable', 503)
      }
      // Retain stale keys during a transient JWKS outage.
    }
  }
  let key = entry.keys.get(kid)
  if (!key && now - entry.lastRefreshAttempt >= JWKS_REFRESH_COOLDOWN_MS) {
    try {
      await refreshTeamKeys(team, entry)
    } catch {
      // Unknown kid refresh failed; fall through to null unless stale cache matched.
    }
    key = entry.keys.get(kid)
  }
  return key ?? null
}

/** Clear JWKS & HMAC caches (for tests). */
export function clearAuthCaches(): void {
  certsCache.clear()
  hmacKeyCache.clear()
}

export async function accessUser(request: Request, env: Env): Promise<string | null> {
  const hasTeam = Boolean(env.ACCESS_TEAM)
  const hasAud = Boolean(env.ACCESS_AUD)
  if (hasTeam !== hasAud) {
    throw new AccessUpstreamError('incomplete Access configuration', 503)
  }

  if (!hasTeam && !hasAud) {
    // Only acceptable in explicit local dev without Cloudflare edge headers or service secret.
    const email = request.headers.get('cf-access-authenticated-user-email')
    if (!email) return null
    const hostname = new URL(request.url).hostname
    const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
    const hasEdgeMarker = request.headers.has('cf-ray')
    if (
      env.ALLOW_INSECURE_DEV === 'true'
      && !env.S2_SERVICE_SECRET
      && !hasEdgeMarker
      && isLoopback
      && request.headers.get('x-dev-user') === email
    ) {
      return email.toLowerCase()
    }
    return null
  }

  const team = env.ACCESS_TEAM!.trim()
  if (!TEAM_HOST_RE.test(team)) {
    throw new AccessUpstreamError('invalid Access team domain', 503)
  }

  const jwt = request.headers.get('cf-access-jwt-assertion')
  if (!jwt) return null
  const parts = jwt.split('.')
  if (parts.length !== 3) return null
  const [h, p, s] = parts as [string, string, string]
  const headerBytes = b64urlDecode(h)
  const payloadBytes = b64urlDecode(p)
  const sigBytes = b64urlDecode(s)
  if (!headerBytes || !payloadBytes || !sigBytes) return null

  let header: { kid?: unknown; alg?: unknown }
  let payload: Claims
  try {
    header = JSON.parse(decoder.decode(headerBytes)) as { kid?: unknown; alg?: unknown }
    payload = JSON.parse(decoder.decode(payloadBytes)) as Claims
  } catch {
    return null
  }

  if (header.alg !== 'RS256') return null
  if (typeof header.kid !== 'string' || header.kid.length === 0 || header.kid.length > 128) return null

  const key = await resolveAccessKey(team, header.kid)
  if (!key) return null

  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    sigBytes as BufferSource,
    encoder.encode(`${h}.${p}`),
  )
  if (!ok) return null

  const now = Math.floor(Date.now() / 1000)
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= now) return null
  if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || payload.nbf > now + MAX_CLOCK_SKEW_SECONDS)) return null
  if (payload.iss !== `https://${team}`) return null
  if (typeof payload.email !== 'string' || payload.email.length === 0) return null

  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (!aud.includes(env.ACCESS_AUD)) return null

  const headerEmail = request.headers.get('cf-access-authenticated-user-email')
  if (headerEmail && headerEmail.toLowerCase() !== payload.email.toLowerCase()) return null

  return payload.email.toLowerCase()
}

async function hmacKeyFor(secret: string): Promise<CryptoKey> {
  const existing = hmacKeyCache.get(secret)
  if (existing) return existing
  if (hmacKeyCache.size >= 2) {
    const oldest = hmacKeyCache.keys().next().value
    if (oldest !== undefined) hmacKeyCache.delete(oldest)
  }
  authMetrics.hmacImportCalls++
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
  hmacKeyCache.set(secret, key)
  return key
}

/** Derive a stable non-secret key identifier from a secret string. */
function keyIdFor(slot: 'current' | 'previous', secret: string): string {
  // Short deterministic tag (no raw secret material exposed)
  let h = 2166136261
  for (let i = 0; i < secret.length; i++) {
    h ^= secret.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${slot === 'current' ? 'k' : 'p'}${(h >>> 0).toString(36)}`
}

/** Mint a scoped, expiring v2 service token bound to one container instance. */
export async function mintServiceToken(
  user: string,
  secret: string,
  options: {
    containerId?: string
    ttlSeconds?: number
    scopes?: readonly string[]
    nowSeconds?: number
  } = {},
): Promise<string> {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  const ttl = options.ttlSeconds ?? DEFAULT_SERVICE_TOKEN_TTL_SECONDS
  const claims: ServiceTokenClaims = {
    sub: user.toLowerCase(),
    cid: options.containerId ?? 'default',
    kid: keyIdFor('current', secret),
    iat: now,
    exp: now + ttl,
    jti: crypto.randomUUID(),
    scopes: options.scopes ?? DEFAULT_CONTAINER_SCOPES,
  }
  const payloadB64 = b64urlEncode(encoder.encode(JSON.stringify(claims)))
  const signingInput = `v2.${payloadB64}`
  const key = await hmacKeyFor(secret)
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(signingInput)))
  return `${signingInput}.${b64urlEncode(mac)}`
}

/** Verify a v2 service token against current and optional previous secret. */
export async function verifyServiceToken(
  request: Request,
  env: Env,
  options: {
    expectedOwner?: string
    expectedContainerId?: string
    requiredScope?: string
    nowSeconds?: number
  } = {},
): Promise<ServiceTokenClaims | null> {
  const auth = request.headers.get('authorization')
  if (!auth || !auth.startsWith('Bearer ')) return null
  const token = auth.slice(7)
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [prefix, payloadB64, macB64] = parts as [string, string, string]
  if (prefix !== 'v2') return null
  if (!env.S2_SERVICE_SECRET && !env.S2_SERVICE_SECRET_PREVIOUS) return null

  const payloadBytes = b64urlDecode(payloadB64)
  const macBytes = b64urlDecode(macB64)
  if (!payloadBytes || !macBytes) return null

  let claims: Partial<ServiceTokenClaims>
  try {
    claims = JSON.parse(decoder.decode(payloadBytes)) as Partial<ServiceTokenClaims>
  } catch {
    return null
  }

  if (
    typeof claims.sub !== 'string' || !claims.sub
    || typeof claims.cid !== 'string' || !claims.cid
    || typeof claims.kid !== 'string' || !claims.kid
    || typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)
    || typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)
    || typeof claims.jti !== 'string' || !claims.jti
    || !Array.isArray(claims.scopes) || !claims.scopes.every((s) => typeof s === 'string')
  ) {
    return null
  }

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (claims.exp <= now || claims.iat > now + MAX_CLOCK_SKEW_SECONDS) return null

  const candidates: Array<{ secret: string; kid: string }> = []
  if (env.S2_SERVICE_SECRET) {
    candidates.push({ secret: env.S2_SERVICE_SECRET, kid: keyIdFor('current', env.S2_SERVICE_SECRET) })
  }
  if (env.S2_SERVICE_SECRET_PREVIOUS) {
    candidates.push({ secret: env.S2_SERVICE_SECRET_PREVIOUS, kid: keyIdFor('previous', env.S2_SERVICE_SECRET_PREVIOUS) })
    // Also accept tokens minted when previous was the current slot.
    candidates.push({ secret: env.S2_SERVICE_SECRET_PREVIOUS, kid: keyIdFor('current', env.S2_SERVICE_SECRET_PREVIOUS) })
  }

  const msgBytes = encoder.encode(`v2.${payloadB64}`)
  let verified = false
  for (const candidate of candidates) {
    if (candidate.kid !== claims.kid) continue
    const key = await hmacKeyFor(candidate.secret)
    if (await crypto.subtle.verify('HMAC', key, macBytes as BufferSource, msgBytes)) {
      verified = true
      break
    }
  }
  if (!verified) return null

  const normalizedSub = claims.sub.toLowerCase()
  if (options.expectedOwner && normalizedSub !== options.expectedOwner.toLowerCase()) return null
  if (options.expectedContainerId && claims.cid !== options.expectedContainerId) return null
  if (options.requiredScope && !claims.scopes.includes(options.requiredScope)) return null

  return {
    sub: normalizedSub,
    cid: claims.cid,
    kid: claims.kid,
    iat: claims.iat,
    exp: claims.exp,
    jti: claims.jti,
    scopes: claims.scopes,
  }
}

/** Convenience wrapper returning the authenticated user subject or null. */
export async function serviceUser(request: Request, env: Env): Promise<string | null> {
  const claims = await verifyServiceToken(request, env)
  return claims?.sub ?? null
}
