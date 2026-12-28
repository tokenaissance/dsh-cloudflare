/**
 * DSH launch-token handoff, server side (decision A4, `docs/v2-saas-modules.md` §3.5).
 *
 * `dsh web` prints its process-level launch token on stdout once it can serve:
 * `dsh web: http://<bind>/?token=<token>`. The token must never reach the
 * browser, so the image entrypoint parks it in `/tmp/dsh-token` inside the
 * container and `WorkspaceDO` does the exchange here:
 *
 *   token (container file) → `GET /?token=…` (server side) → `Set-Cookie` →
 *   DSH cookie kept in DO memory → injected into every forwarded request.
 *
 * Cookie shape (`@deepseek-ai/dsh-client-connection`, browser-session): the
 * name is `dsh-auth-` + base64url(sha256(authority)) and the value is an
 * HMAC-signed payload bound to that authority. The DO forwards with
 * the tenant authority (or `container` when the DO has no handle) on both the
 * exchange and every proxied request — the cookie name and the signed audience
 * always match.
 *
 * The launch token is never logged: diagnostics only ever mention its length or
 * a short prefix.
 */

/** `?token=<base64url>` (or `&token=…`) as printed in the launch line. */
const TOKEN_QUERY = /[?&]token=([A-Za-z0-9_-]+)/g;
/** The exchange only accepts a real launch token (32 random bytes, base64url). */
const TOKEN_VALUE = /^[A-Za-z0-9_-]{8,}$/;

/** The last `?token=<launch-token>` in a process log, or null when there is none. */
export function parseTokenFromLog(text: string): string | null {
  let token: string | null = null;
  for (const match of text.matchAll(TOKEN_QUERY)) token = match[1]!;
  return token;
}

/**
 * `name=value` of the first `Set-Cookie` header, without its attributes, or
 * null when the response carries no usable cookie.
 */
export function cookieFromSetCookie(headers: Headers): string | null {
  // `getSetCookie()` is the standard accessor (and what Workers expose); the
  // single `get('set-cookie')` fallback covers runtimes that omit it.
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] })
    .getSetCookie;
  const values =
    typeof getSetCookie === 'function'
      ? getSetCookie.call(headers)
      : [headers.get('set-cookie')];
  for (const value of values) {
    if (!value) continue;
    const pair = value.split(';', 1)[0]?.trim();
    if (!pair) continue;
    const eq = pair.indexOf('=');
    // A cookie needs a non-empty name; a stray `=value` is not one.
    if (eq <= 0) continue;
    return pair;
  }
  return null;
}

/**
 * Read the container's launch token and exchange it for the DSH cookie.
 *
 * `exec` runs in the container (the entrypoint wrote `/tmp/dsh-token`), `port`
 * is the container's TCP endpoint. Returns `name=value` for the injected cookie
 * header, or null when there is no token, the exchange is not a redirect, or no
 * cookie came back. The token itself is never returned or logged.
 */
export async function fetchDshCookie(
  exec: (
    argv: string[]
  ) => Promise<{ output(): Promise<{ stdout: ArrayBuffer | Uint8Array }> }>,
  port: {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  }
): Promise<string | null> {
  const process = await exec(['sh', '-c', 'cat /tmp/dsh-token 2>/dev/null']);
  const { stdout } = await process.output();
  // Workers' `ExecProcess.output()` returns an ArrayBuffer; the app shim uses Uint8Array.
  const token = new TextDecoder().decode(stdout).trim();
  if (!TOKEN_VALUE.test(token)) return null;

  // Server-side only: the redirect and its cookie stay inside the DO/container
  // hop. `redirect: 'manual'` keeps the Set-Cookie visible instead of chasing
  // the 303 to the app root.
  const response = await port.fetch(
    `http://container/?token=${encodeURIComponent(token)}`,
    { redirect: 'manual' }
  );
  const cookie =
    response.status === 303 || response.status === 302
      ? cookieFromSetCookie(response.headers)
      : null;
  try {
    await response.body?.cancel();
  } catch {
    // The exchange response is tiny; a failed cancel must not fail auth.
  }
  return cookie;
}
