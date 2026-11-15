/**
 * S2 Worker: identity + routing in front of one SessionDO per user.
 * Container-side providers call /v1/*; the DO owns the session event table.
 */
export { SessionDO } from './session-do'

export interface Env {
  SESSION: DurableObjectNamespace
  BLOBS: R2Bucket
}

function userOf(request: Request): string | undefined {
  // TODO: Cloudflare Access / own IdP; replace this stub.
  return request.headers.get('cf-access-authenticated-user-email') ?? undefined
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const user = userOf(request)
    if (!user) return new Response('unauthenticated', { status: 401 })

    const url = new URL(request.url)
    const parts = url.pathname.split('/').filter(Boolean)

    // /v1/sessions/:id/:rest* -> that user's SessionDO
    if (parts[0] === 'v1' && parts[1] === 'sessions') {
      const stub = env.SESSION.get(env.SESSION.idFromName(user))
      return stub.fetch(request)
    }

    // /v1/blobs/:key -> R2
    if (parts[0] === 'v1' && parts[1] === 'blobs' && parts.length === 3) {
      const key = decodeURIComponent(parts[2])
      if (request.method === 'PUT') {
        await env.BLOBS.put(key, request.body, { httpMetadata: request.headers })
        return new Response(null, { status: 204 })
      }
      if (request.method === 'GET') {
        const obj = await env.BLOBS.get(key)
        return obj ? new Response(obj.body, { headers: { 'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream' } }) : new Response('not found', { status: 404 })
      }
      if (request.method === 'DELETE') {
        await env.BLOBS.delete(key)
        return new Response(null, { status: 204 })
      }
    }

    return new Response('not found', { status: 404 })
  },
}
