import { WorkspaceDO } from '../src/workspace-do'
import app from '../src/index'
import { serviceUser } from '../src/access'
export { InternalAPI, SessionDO } from '../src/index'
export { WorkspaceDO }
import type { Env } from '../src/env'

export class EgressProbe extends WorkspaceDO {
  async fetch(_request: Request): Promise<Response> {
    const request = new Request('http://dev.dsh.example/', { headers: { 'x-dsh-handle': 'dev' } })
    const ready = await super.fetch(request)
    if (!ready.ok) return new Response('DSH did not start.', { status: 502 })
    await ready.body?.cancel()
    const container = this.ctx.container!
    const checks = [
      ['deepseek', ['sh', '-c', 'curl -sS -o /dev/null -w "%{http_code}" --connect-timeout 10 --max-time 20 https://api.deepseek.com/']],
      ['npm', ['sh', '-c', 'curl -sS -o /dev/null -w "%{http_code}" --connect-timeout 10 --max-time 20 https://registry.npmjs.org/']],
      ['github', ['sh', '-c', 'curl -sS -o /dev/null -w "%{http_code}" --connect-timeout 10 --max-time 20 https://github.com/']],
      ['http', ['sh', '-c', 'curl -sS -o /dev/null -w "%{http_code}" --connect-timeout 10 --max-time 20 http://example.com/']],
      ['tcp', ['node', '-e', 'const s=require("net").connect(443,"registry.npmjs.org",()=>{console.log("200");s.destroy()});s.setTimeout(10000,()=>s.destroy(new Error("timeout")));s.on("error",()=>process.exit(1))']],
      ['internal', ['sh', '-c', 'curl -fsS -o /dev/null -w "%{http_code}" --connect-timeout 10 --max-time 20 -H "Authorization: Bearer $DSH_S2_TOKEN" http://dsh.internal/v1/sessions']],
    ] as const
    const results: Record<string, { exitCode: number; status: string }> = {}
    for (const [name, command] of checks) {
      const process = await container.exec([...command])
      const output = await process.output()
      results[name] = { exitCode: output.exitCode, status: new TextDecoder().decode(output.stdout).trim() }
    }
    return Response.json(results)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname === '/public-token') {
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.S2_SERVICE_SECRET!), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
      const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(env.OWNER_EMAIL)))
      const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
      const token = `v1.${b64(new TextEncoder().encode(env.OWNER_EMAIL))}.${b64(mac)}`
      const probe = new Request('http://public.example/v1/sessions', { headers: { authorization: `Bearer ${token}` } })
      if (await serviceUser(probe, env) !== env.OWNER_EMAIL) return new Response('The test token is invalid.', { status: 500 })
      return app.fetch(probe, env)
    }
    const id = env.WORKSPACE.idFromName(`ws:${env.OWNER_EMAIL}`)
    return env.WORKSPACE.get(id).fetch('http://local-test/')
  },
}
