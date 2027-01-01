import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const RUNTIME_DIR = resolve(__dirname, '..')
const WORKER_DIR = join(RUNTIME_DIR, 'worker')
const ESBUILD_BIN = join(RUNTIME_DIR, 'node_modules', '.pnpm', '@esbuild+linux-x64@0.28.2', 'node_modules', '@esbuild', 'linux-x64', 'bin', 'esbuild')

function loadWorkerModule(relPath: string): Promise<Record<string, any>> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sec-test-'))
  const stub = join(dir, 'cf-workers.mjs')
  writeFileSync(stub, `
export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
`)
  const out = join(dir, 'bundle.mjs')
  const r = spawnSync(ESBUILD_BIN, [join(WORKER_DIR, 'src', relPath), '--bundle', '--platform=node', '--format=esm', `--alias:cloudflare:workers=${stub}`, `--outfile=${out}`], { encoding: 'utf8' })
  if (r.status !== 0) { rmSync(dir, { recursive: true, force: true }); throw new Error(`esbuild failed: ${r.stderr}`) }
  return import(pathToFileURL(out).href).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeJwt(header: Record<string, unknown>, payload: Record<string, unknown>, privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url')
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')
  return `${h}.${p}.${sig}`
}

test('Access JWT: rejects alg:none, HS256, 4-part, expired, future nbf, mismatch email; rotates on kid miss with cooldown', async () => {
  const accessMod = await loadWorkerModule('access.ts')
  const { accessUser, clearAuthCaches, getAuthMetrics, resetAuthMetrics, AccessUpstreamError } = accessMod
  const k1 = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const k2 = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk1 = { ...k1.publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
  const jwk2 = { ...k2.publicKey.export({ format: 'jwk' }), kid: 'kid-2', alg: 'RS256', use: 'sig' }
  const env = { ACCESS_TEAM: 'team.cloudflareaccess.com', ACCESS_AUD: 'aud-1' }
  const now = Math.floor(Date.now() / 1000)

  const nativeFetch = globalThis.fetch
  let activeKeys = [jwk1]
  let failJwks = false
  globalThis.fetch = (async () => {
    if (failJwks) return new Response('down', { status: 503 })
    return Response.json({ keys: activeKeys })
  }) as typeof fetch

  try {
    clearAuthCaches()
    resetAuthMetrics()

    const validJwt = makeJwt({ alg: 'RS256', kid: 'kid-1' }, { iss: 'https://team.cloudflareaccess.com', aud: ['aud-1'], email: 'Alice@Example.com', exp: now + 300 }, k1.privateKey)
    assert.equal(await accessUser(new Request('https://dsh.example/', { headers: { 'cf-access-jwt-assertion': validJwt } }), env), 'alice@example.com')
    // Second call reuses cached CryptoKey (0 extra RSA imports!)
    assert.equal(await accessUser(new Request('https://dsh.example/', { headers: { 'cf-access-jwt-assertion': validJwt } }), env), 'alice@example.com')
    assert.equal(getAuthMetrics().rsaImportCalls, 1)
    assert.equal(getAuthMetrics().jwksFetchCount, 1)

    // alg:none rejected
    const noneJwt = `${Buffer.from('{"alg":"none","kid":"kid-1"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss: 'https://team.cloudflareaccess.com', aud: ['aud-1'], email: 'a@b.com', exp: now + 300 })).toString('base64url')}.sig`
    assert.equal(await accessUser(new Request('https://dsh.example/', { headers: { 'cf-access-jwt-assertion': noneJwt } }), env), null)

    // alg:HS256 rejected
    const hsJwt = makeJwt({ alg: 'HS256', kid: 'kid-1' }, { iss: 'https://team.cloudflareaccess.com', aud: ['aud-1'], email: 'a@b.com', exp: now + 300 }, k1.privateKey)
    assert.equal(await accessUser(new Request('https://dsh.example/', { headers: { 'cf-access-jwt-assertion': hsJwt } }), env), null)

    // 4-part JWT rejected
    assert.equal(await accessUser(new Request('https://dsh.example/', { headers: { 'cf-access-jwt-assertion': `${validJwt}.extra` } }), env), null)

    // Expired JWT rejected
    const expJwt = makeJwt({ alg: 'RS256', kid: 'kid-1' }, { iss: 'https://team.cloudflareaccess.com', aud: ['aud-1'], email: 'a@b.com', exp: now }, k1.privateKey)
    assert.equal(await accessUser(new Request('https://dsh.example/', { headers: { 'cf-access-jwt-assertion': expJwt } }), env), null)

    // Future nbf rejected
    const nbfJwt = makeJwt({ alg: 'RS256', kid: 'kid-1' }, { iss: 'https://team.cloudflareaccess.com', aud: ['aud-1'], email: 'a@b.com', exp: now + 300, nbf: now + 3600 }, k1.privateKey)
    assert.equal(await accessUser(new Request('https://dsh.example/', { headers: { 'cf-access-jwt-assertion': nbfJwt } }), env), null)

    // Mismatched email header rejected
    assert.equal(await accessUser(new Request('https://dsh.example/', { headers: { 'cf-access-jwt-assertion': validJwt, 'cf-access-authenticated-user-email': 'mallory@example.com' } }), env), null)

    // Partial Access config fails closed with AccessUpstreamError (503) — NEVER dev bypass!
    await assert.rejects(
      () => accessUser(new Request('http://localhost/', { headers: { 'cf-access-authenticated-user-email': 'dev@example.com', 'x-dev-user': 'dev@example.com' } }), { ACCESS_TEAM: 'team.cloudflareaccess.com', ALLOW_INSECURE_DEV: 'true' }),
      AccessUpstreamError,
    )

    // Dev bypass rejected when cf-ray header is present!
    assert.equal(
      await accessUser(
        new Request('http://localhost/', { headers: { 'cf-access-authenticated-user-email': 'dev@example.com', 'x-dev-user': 'dev@example.com', 'cf-ray': 'abc123' } }),
        { ALLOW_INSECURE_DEV: 'true' },
      ),
      null,
    )

    // JWKS outage with empty cache throws AccessUpstreamError (503)
    clearAuthCaches()
    failJwks = true
    await assert.rejects(
      () => accessUser(new Request('https://dsh.example/', { headers: { 'cf-access-jwt-assertion': validJwt } }), env),
      AccessUpstreamError,
    )

    // Unknown kid triggers at most 1 refresh per 15s cooldown (blocks flood DoS!)
    failJwks = false
    clearAuthCaches()
    resetAuthMetrics()
    activeKeys = [jwk1, jwk2]
    for (let i = 0; i < 50; i++) {
      const badKidJwt = makeJwt({ alg: 'RS256', kid: `unknown-${i}` }, { iss: 'https://team.cloudflareaccess.com', aud: ['aud-1'], email: 'a@b.com', exp: now + 300 }, k1.privateKey)
      assert.equal(await accessUser(new Request('https://dsh.example/', { headers: { 'cf-access-jwt-assertion': badKidJwt } }), env), null)
    }
    assert.equal(getAuthMetrics().jwksFetchCount, 1)

    // Valid rotated kid-2 succeeds immediately without waiting 5 minutes
    const k2Jwt = makeJwt({ alg: 'RS256', kid: 'kid-2' }, { iss: 'https://team.cloudflareaccess.com', aud: ['aud-1'], email: 'bob@example.com', exp: now + 300 }, k2.privateKey)
    assert.equal(await accessUser(new Request('https://dsh.example/', { headers: { 'cf-access-jwt-assertion': k2Jwt } }), env), 'bob@example.com')
  } finally {
    globalThis.fetch = nativeFetch
  }
})

test('Service tokens v2: strict base64url, expiry, containerId binding, scopes, and dual-secret rotation', async () => {
  const { mintServiceToken, verifyServiceToken, clearAuthCaches } = await loadWorkerModule('access.ts')
  clearAuthCaches()
  const now = 1_800_000_000
  const tok = await mintServiceToken('Alice@Example.com', 'secret-old', { containerId: 'cid-1', ttlSeconds: 600, scopes: ['sessions:rw'], nowSeconds: now })
  assert.ok(tok.startsWith('v2.'))
  assert.equal(tok.split('.').length, 3)

  // Valid under current secret
  const claims = await verifyServiceToken(new Request('http://dsh.internal/v1/sessions', { headers: { authorization: `Bearer ${tok}` } }), { S2_SERVICE_SECRET: 'secret-old' }, { expectedOwner: 'alice@example.com', expectedContainerId: 'cid-1', requiredScope: 'sessions:rw', nowSeconds: now + 10 })
  assert.equal(claims?.sub, 'alice@example.com')

  // Trailing segment rejected
  assert.equal(await verifyServiceToken(new Request('http://dsh.internal/', { headers: { authorization: `Bearer ${tok}.extra` } }), { S2_SERVICE_SECRET: 'secret-old' }, { nowSeconds: now + 10 }), null)

  // Expired rejected
  assert.equal(await verifyServiceToken(new Request('http://dsh.internal/', { headers: { authorization: `Bearer ${tok}` } }), { S2_SERVICE_SECRET: 'secret-old' }, { nowSeconds: now + 600 }), null)

  // Wrong containerId rejected
  assert.equal(await verifyServiceToken(new Request('http://dsh.internal/', { headers: { authorization: `Bearer ${tok}` } }), { S2_SERVICE_SECRET: 'secret-old' }, { expectedContainerId: 'cid-2', nowSeconds: now + 10 }), null)

  // Missing scope rejected
  assert.equal(await verifyServiceToken(new Request('http://dsh.internal/', { headers: { authorization: `Bearer ${tok}` } }), { S2_SERVICE_SECRET: 'secret-old' }, { requiredScope: 'credentials:rw', nowSeconds: now + 10 }), null)

  // Dual-secret rotation accepts previous secret!
  const rotatedEnv = { S2_SERVICE_SECRET: 'secret-new', S2_SERVICE_SECRET_PREVIOUS: 'secret-old' }
  assert.equal((await verifyServiceToken(new Request('http://dsh.internal/', { headers: { authorization: `Bearer ${tok}` } }), rotatedEnv, { nowSeconds: now + 10 }))?.sub, 'alice@example.com')

  // Legacy v1 unsigned/non-expiring token rejected
  const v1 = `v1.${Buffer.from('alice@example.com').toString('base64')}.aaaa`
  assert.equal(await verifyServiceToken(new Request('http://dsh.internal/', { headers: { authorization: `Bearer ${v1}` } }), { S2_SERVICE_SECRET: 'secret-old' }, { nowSeconds: now + 10 }), null)
})

test('Worker index.ts: tenant origin isolation, RFC1123 handles, auth strip, R2 key traversal, XSS headers, chunked 411, lying Content-Length', async () => {
  const mod = await loadWorkerModule('index.ts')
  const app = mod.default
  let forwardedToWorkspace: Request | null = null
  const r2Store = new Map<string, { data: Uint8Array; httpMetadata: unknown; httpEtag: string }>()

  const env = {
    BASE_DOMAIN: 'DSH.Example',
    OWNER_EMAIL: 'dev@example.com',
    WORKSPACE_HANDLE: 'dev',
    ALLOW_INSECURE_DEV: 'true',
    SESSION: {
      idFromName: (n: string) => n,
      get: () => ({ fetch: async () => Response.json({ ok: true }) }),
    },
    WORKSPACE: {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: async (req: Request) => {
          forwardedToWorkspace = req
          return new Response('workspace-ok', { status: 200 })
        },
      }),
    },
    BLOBS: {
      async head(key: string) {
        const o = r2Store.get(key)
        return o ? { size: o.data.byteLength, httpMetadata: o.httpMetadata, httpEtag: o.httpEtag } : null
      },
      async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts: { httpMetadata?: unknown; onlyIf?: { etagDoesNotMatch?: string } }) {
        if (opts?.onlyIf?.etagDoesNotMatch === '*' && r2Store.has(key)) return null
        let data: Uint8Array
        if (body instanceof Uint8Array) data = body
        else {
          const chunks: Uint8Array[] = []
          const reader = body.getReader()
          while (true) {
            const { value, done } = await reader.read()
            if (done) break
            if (value) chunks.push(value)
          }
          data = new Uint8Array(Buffer.concat(chunks))
        }
        const entry = { data, httpMetadata: opts?.httpMetadata, httpEtag: `"e-${data.byteLength}"` }
        r2Store.set(key, entry)
        return { httpEtag: entry.httpEtag }
      },
      async get(key: string, opts?: { range?: { offset: number; length: number } }) {
        const o = r2Store.get(key)
        if (!o) return null
        const slice = opts?.range ? o.data.subarray(opts.range.offset, opts.range.offset + opts.range.length) : o.data
        return { body: slice, size: o.data.byteLength, httpMetadata: o.httpMetadata, httpEtag: o.httpEtag }
      },
      async delete(key: string) { r2Store.delete(key) },
    },
  }

  // Provide FixedLengthStream shim for Node test runtime
  if (!(globalThis as Record<string, unknown>).FixedLengthStream) {
    (globalThis as Record<string, unknown>).FixedLengthStream = class {
      readable: ReadableStream<Uint8Array>
      writable: WritableStream<Uint8Array>
      constructor() {
        const ts = new TransformStream<Uint8Array, Uint8Array>()
        this.readable = ts.readable
        this.writable = ts.writable
      }
    }
  }

  const devHeaders = { 'cf-access-authenticated-user-email': 'dev@example.com', 'x-dev-user': 'dev@example.com' }

  // 1. Tenant origin /v1/* MUST route to WorkspaceDO (NEVER provider API!) using a real signed Access JWT
  const { clearAuthCaches } = await loadWorkerModule('access.ts')
  void clearAuthCaches
  const tKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const tJwk = { ...tKeys.publicKey.export({ format: 'jwk' }), kid: 't-kid', alg: 'RS256', use: 'sig' }
  const tJwt = makeJwt({ alg: 'RS256', kid: 't-kid' }, { iss: 'https://t.cloudflareaccess.com', aud: ['t-aud'], email: 'dev@example.com', exp: Math.floor(Date.now() / 1000) + 300 }, tKeys.privateKey)
  const nativeFetch = globalThis.fetch
  globalThis.fetch = (async () => Response.json({ keys: [tJwk] })) as typeof fetch
  try {
    const prodEnv = { ...env, ACCESS_TEAM: 't.cloudflareaccess.com', ACCESS_AUD: 't-aud', ALLOW_INSECURE_DEV: undefined }
    forwardedToWorkspace = null
    const tenantRes = await app.fetch(new Request('https://dev.dsh.example/v1/credentials/refs/DEEPSEEK_API_KEY', {
      headers: { 'cf-access-jwt-assertion': tJwt, authorization: 'Bearer secret', cookie: 'app=1' },
    }), prodEnv)
    assert.equal(tenantRes.status, 200)
    assert.ok(forwardedToWorkspace !== null)
    const fwd = forwardedToWorkspace as Request
    assert.equal(fwd.headers.get('authorization'), null)
    assert.equal(fwd.headers.get('cookie'), null)
    assert.equal(fwd.headers.get('cf-access-jwt-assertion'), null)
    assert.equal(fwd.headers.get('x-dev-user'), null)
    assert.equal(fwd.headers.get('x-dsh-handle'), 'dev')
    assert.equal(fwd.headers.get('x-dsh-owner'), 'dev@example.com')

    // 2. Leading-hyphen handle rejected (not routed as handle!)
    forwardedToWorkspace = null
    const hyphenRes = await app.fetch(new Request('https://-bad.dsh.example/', { headers: { 'cf-access-jwt-assertion': tJwt } }), prodEnv)
    assert.equal(hyphenRes.headers.get('content-security-policy'), "default-src 'none'")
    assert.equal(forwardedToWorkspace, null)
  } finally {
    globalThis.fetch = nativeFetch
  }

  // 3. R2 key traversal & malformed percent-encoding return 400 (never 500)
  for (const badKey of ['%2e%2e%2fother', 'a%5cb', '%00', '%E0%A4%A']) {
    const r = await app.fetch(new Request(`http://localhost/v1/blobs/${badKey}`, { headers: devHeaders }), env)
    assert.equal(r.status, 400, `expected 400 for key ${badKey}`)
  }

  // 4. Chunked PUT without Content-Length rejected with 411
  const noCl = await app.fetch(new Request('http://localhost/v1/blobs/test.bin', { method: 'PUT', body: 'hi', headers: devHeaders }), env)
  assert.equal(noCl.status, 411)

  // 5. Lying Content-Length mismatch rejected (stream aborted!)
  const lyingCl = await app.fetch(new Request('http://localhost/v1/blobs/lying.bin', {
    method: 'PUT',
    body: 'hello world!',
    headers: { ...devHeaders, 'content-length': '5' },
  }), env)
  assert.equal(lyingCl.status, 400)
  assert.equal(r2Store.has('u/dev%40example.com/lying.bin'), false)

  // 6. R2 metadata strips Authorization/Cookie and prevents Stored XSS (text/html -> octet-stream + nosniff + attachment + CSP)
  const putHtml = await app.fetch(new Request('http://localhost/v1/blobs/evil.html', {
    method: 'PUT',
    body: '<script>alert(1)</script>',
    headers: { ...devHeaders, authorization: 'Bearer leak-me', 'content-type': 'text/html', 'content-length': '25' },
  }), env)
  assert.equal(putHtml.status, 204)
  const storedMeta = r2Store.get('u/dev%40example.com/evil.html')!.httpMetadata as Record<string, unknown>
  assert.deepEqual(storedMeta, { contentType: 'application/octet-stream' })

  const getHtml = await app.fetch(new Request('http://localhost/v1/blobs/evil.html', { headers: devHeaders }), env)
  assert.equal(getHtml.status, 200)
  assert.equal(getHtml.headers.get('content-type'), 'application/octet-stream')
  assert.equal(getHtml.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(getHtml.headers.get('content-disposition'), 'attachment')
  assert.equal(getHtml.headers.get('content-security-policy'), "default-src 'none'; sandbox")

  // 7. HEAD & Range GET
  const headRes = await app.fetch(new Request('http://localhost/v1/blobs/evil.html', { method: 'HEAD', headers: devHeaders }), env)
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('content-length'), '25')
  const rangeRes = await app.fetch(new Request('http://localhost/v1/blobs/evil.html', { headers: { ...devHeaders, range: 'bytes=0-6' } }), env)
  assert.equal(rangeRes.status, 206)
  assert.equal(rangeRes.headers.get('content-range'), 'bytes 0-6/25')
  assert.equal(await rangeRes.text(), '<script')

  // 8. If-None-Match: * CAS returns 412 on duplicate
  const dupRes = await app.fetch(new Request('http://localhost/v1/blobs/evil.html', {
    method: 'PUT',
    body: 'x',
    headers: { ...devHeaders, 'content-length': '1', 'if-none-match': '*' },
  }), env)
  assert.equal(dupRes.status, 412)

  // 9. Unsupported HTTP method returns 405
  const patchRes = await app.fetch(new Request('http://localhost/v1/blobs/evil.html', { method: 'PATCH', headers: devHeaders }), env)
  assert.equal(patchRes.status, 405)
})
