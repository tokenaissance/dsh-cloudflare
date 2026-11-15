/**
 * dsh-cloudflare Worker (v1).
 *
 *   <handle>.<BASE_DOMAIN>  -> WorkspaceDO -> container: dsh --profile web
 *   <BASE_DOMAIN>/v1/*      -> provider API (SessionDO SQLite, R2 blobs, KV creds)
 *   anything else           -> a tiny landing response
 *
 * Auth: Cloudflare Access terminates in front and injects
 * `cf-access-authenticated-user-email`; the Worker trusts that header.
 */
export { SessionDO } from './session-do'
export { WorkspaceDO } from './workspace-do'

export interface Env {
  SESSION: DurableObjectNamespace
  WORKSPACE: DurableObjectNamespace
  BLOBS: R2Bucket
  CREDENTIALS: KVNamespace
  BASE_DOMAIN: string
}

function userOf(request: Request): string | null {
  const email = request.headers.get('cf-access-authenticated-user-email')
  if (email) return email
  // Local/dev fallback; wrangler dev only. Never enable in production.
  return request.headers.get('x-dev-user')
}

function handleOf(host: string, base: string): string | null {
  if (!host.endsWith('.' + base)) return null
  const handle = host.slice(0, -(base.length + 1))
  return handle && /^[a-z0-9-]{1,63}$/.test(handle) ? handle : null
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const user = userOf(request)
    if (!user) return new Response('unauthenticated', { status: 401 })

    const url = new URL(request.url)
    const handle = handleOf(url.hostname, env.BASE_DOMAIN)
    if (handle) {
      // One container per user; session multiplexing happens inside dsh.
      const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(`ws:${handle}`))
      return stub.fetch(request)
    }

    if (url.pathname.startsWith('/v1/')) return api(request, env, user)

    return new Response(
      `<html><body style="font-family:system-ui">
        <h1>dsh-cloudflare</h1>
        <p>Sign in and open <code>https://&lt;your-handle&gt;.${env.BASE_DOMAIN}</code>.</p>
      </body></html>`,
      { headers: { 'content-type': 'text/html; charset=utf-8' } },
    )
  },
}

/** Provider-facing API: events (SessionDO), blobs (R2), credentials (KV). */
async function api(request: Request, env: Env, user: string): Promise<Response> {
  const url = new URL(request.url)
  const parts = url.pathname.split('/').filter(Boolean) // v1, sessions|blobs|credentials, ...
  const scope = parts[1]
  const sessionStub = () => env.SESSION.get(env.SESSION.idFromName(`sessions:${user}`))

  if (scope === 'sessions') return sessionStub().fetch(request)

  if (scope === 'blobs' && parts[2]) {
    const key = `u/${user}/${decodeURIComponent(parts.slice(2).join('/'))}`
    if (request.method === 'PUT') {
      await env.BLOBS.put(key, request.body, { httpMetadata: request.headers })
      return new Response(null, { status: 204 })
    }
    if (request.method === 'GET') {
      const obj = await env.BLOBS.get(key)
      return obj
        ? new Response(obj.body, { headers: { 'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream' } })
        : new Response('not found', { status: 404 })
    }
    if (request.method === 'DELETE') {
      await env.BLOBS.delete(key)
      return new Response(null, { status: 204 })
    }
  }

  if (scope === 'credentials' && parts[2]) {
    const key = `u/${user}/${decodeURIComponent(parts[2])}`
    if (request.method === 'GET') {
      const value = await env.CREDENTIALS.get(key)
      return value === null ? new Response('not found', { status: 404 }) : Response.json({ value })
    }
    if (request.method === 'PUT') {
      const body = (await request.json()) as { value: string }
      await env.CREDENTIALS.put(key, body.value)
      return new Response(null, { status: 204 })
    }
  }

  return new Response('not found', { status: 404 })
}
