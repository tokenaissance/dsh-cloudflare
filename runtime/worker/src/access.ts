/**
 * Cloudflare Access JWT verification. The Worker trusts the Access email
 * header only after checking `Cf-Access-Jwt-Assertion` against the team's
 * JWKS, audience and expiry. In `dev` (x-dev-user) the check is skipped.
 */
import type { Env } from './env'

interface Claims {
  aud?: string | string[]
  iss?: string
  exp?: number
  email?: string
}

interface Jwk {
  kid: string
  kty: string
  n?: string
  e?: string
  alg?: string
}

let certsCache: { at: number; keys: Jwk[] } | undefined

async function keysOf(team: string): Promise<Jwk[]> {
  if (certsCache && Date.now() - certsCache.at < 5 * 60_000) return certsCache.keys
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`)
  if (!res.ok) throw new Error(`access certs ${res.status}`)
  const body = (await res.json()) as { keys?: Jwk[] }
  const keys = body.keys ?? []
  certsCache = { at: Date.now(), keys }
  return keys
}

const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

export async function accessUser(request: Request, env: Env): Promise<string | null> {
  const email = request.headers.get('cf-access-authenticated-user-email')
  if (!email) return null
  if (!env.ACCESS_TEAM || !env.ACCESS_AUD) {
    // Only acceptable in local dev; production must set both vars.
    return env.ALLOW_INSECURE_DEV === 'true' && !env.S2_SERVICE_SECRET && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(request.url).hostname) && request.headers.get('x-dev-user') === email ? email.toLowerCase() : null
  }
  const jwt = request.headers.get('cf-access-jwt-assertion')
  if (!jwt) return null
  try {
  const [h, p, s] = jwt.split('.')
  if (!h || !p || !s) return null
  const header = JSON.parse(new TextDecoder().decode(b64url(h))) as { kid?: string; alg?: string }
  const payload = JSON.parse(new TextDecoder().decode(b64url(p))) as Claims
  const keys = await keysOf(env.ACCESS_TEAM)
  const jwk = keys.find((k) => k.kid === header.kid)
  if (!jwk || !jwk.n || !jwk.e) return null
  const key = await crypto.subtle.importKey('jwk', { ...jwk, ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(s), new TextEncoder().encode(`${h}.${p}`))
  if (!ok) return null
  const now = Math.floor(Date.now() / 1000)
  if (!payload.exp || payload.exp <= now) return null
  if (payload.iss !== `https://${env.ACCESS_TEAM}`) return null
  if (!payload.email || payload.email.toLowerCase() !== email.toLowerCase()) return null
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (!aud.includes(env.ACCESS_AUD)) return null
  return email.toLowerCase()
  } catch {
    return null
  }
}

/** Per-container service token: v1.<base64url(user)>.<base64url(HMAC-SHA256(user))>. */
export async function serviceUser(request: Request, env: Env): Promise<string | null> {
  const auth = request.headers.get('authorization')
  if (!auth || !auth.startsWith('Bearer ')) return null
  const [prefix, user, mac] = auth.slice(7).split('.')
  if (prefix !== 'v1' || !user || !mac || !env.S2_SERVICE_SECRET) return null
  try {
  const decoded = new TextDecoder().decode(Uint8Array.from(atob(user), (c) => c.charCodeAt(0)))
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.S2_SERVICE_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(decoded)))
  const given = Uint8Array.from(atob(mac), (c) => c.charCodeAt(0))
  if (given.length !== expected.length) return null
  let diff = 0
  for (let i = 0; i < given.length; i++) diff |= given[i] ^ expected[i]
  return diff === 0 ? decoded : null
  } catch { return null }
}
