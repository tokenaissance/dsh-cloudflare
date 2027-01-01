/**
 * DSH launch-token handoff, server side.
 *
 * Security & performance fixes:
 * - Requires launch token >= 32 base64url chars (rejects partial/torn tokens).
 * - Filters `Set-Cookie` specifically for `dsh-auth-` (and optional exact
 *   authority-bound cookie name) instead of blindly accepting the first cookie.
 * - Executes `['cat', '/tmp/dsh-token']` directly without spawning `sh -c`
 *   (cuts container process forks in half per token read).
 */

const TOKEN_QUERY = /[?&]token=([A-Za-z0-9_-]+)/g
const TOKEN_VALUE = /^[A-Za-z0-9_-]{32,}$/
const DSH_AUTH_COOKIE_PREFIX = 'dsh-auth-'

/** The last `?token=<launch-token>` in a process log, or null when there is none. */
export function parseTokenFromLog(text: string): string | null {
  let token: string | null = null
  for (const match of text.matchAll(TOKEN_QUERY)) token = match[1]!
  return token
}

/**
 * `name=value` of the `dsh-auth-*` `Set-Cookie` header, without its attributes,
 * or null when the response carries no matching DSH session cookie.
 */
export function cookieFromSetCookie(headers: Headers, expectedName?: string): string | null {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie
  const values = typeof getSetCookie === 'function'
    ? getSetCookie.call(headers)
    : [headers.get('set-cookie')]
  for (const value of values) {
    if (!value) continue
    const pair = value.split(';', 1)[0]?.trim()
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq)
    if (expectedName) {
      if (name === expectedName) return pair
      continue
    }
    if (name.startsWith(DSH_AUTH_COOKIE_PREFIX)) return pair
  }
  return null
}

/**
 * Read the container's launch token and exchange it for the DSH cookie.
 * The token itself is never returned or logged.
 */
export async function fetchDshCookie(
  exec: (
    argv: string[]
  ) => Promise<{ output(): Promise<{ stdout: ArrayBuffer | Uint8Array }> }>,
  port: {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  },
  expectedCookieName?: string,
): Promise<string | null> {
  const process = await exec(['cat', '/tmp/dsh-token'])
  const { stdout } = await process.output()
  const token = new TextDecoder().decode(stdout).trim()
  if (!TOKEN_VALUE.test(token)) return null

  const response = await port.fetch(
    `http://container/?token=${encodeURIComponent(token)}`,
    { redirect: 'manual' },
  )
  const cookie = response.status === 303 || response.status === 302
    ? cookieFromSetCookie(response.headers, expectedCookieName)
    : null
  try {
    await response.body?.cancel()
  } catch {
    // Tiny exchange response; ignore cancel error.
  }
  return cookie
}
