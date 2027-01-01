import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentError } from '@deepseek-ai/dsh-attachment'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import { StorageError } from '@deepseek-ai/dsh-storage'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply as applyStorage } from '../packages/storage-do/src/index.ts'
import { apply as applyCredentials } from '../packages/credentials-kv/src/index.ts'
import { apply as applyAttachments } from '../packages/attachment-r2/src/index.ts'
import { apply as applySpill } from '../packages/spill-r2/src/index.ts'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string) => any }

const __dirname = dirname(fileURLToPath(import.meta.url))
const RUNTIME_DIR = resolve(__dirname, '..')
const WORKER_DIR = join(RUNTIME_DIR, 'worker')
const ESBUILD_BIN = join(RUNTIME_DIR, 'node_modules', '.pnpm', '@esbuild+linux-x64@0.28.2', 'node_modules', '@esbuild', 'linux-x64', 'bin', 'esbuild')

function loadSessionDo(): Promise<{ SessionDO: new (ctx: any, env: any) => any }> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-prov-test-'))
  const stub = join(dir, 'cf-workers.mjs')
  writeFileSync(stub, `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`)
  const out = join(dir, 'session-do.mjs')
  const r = spawnSync(ESBUILD_BIN, [join(WORKER_DIR, 'src', 'session-do.ts'), '--bundle', '--platform=node', '--format=esm', `--alias:cloudflare:workers=${stub}`, `--outfile=${out}`], { encoding: 'utf8' })
  if (r.status !== 0) { rmSync(dir, { recursive: true, force: true }); throw new Error(`esbuild failed: ${r.stderr}`) }
  return import(pathToFileURL(out).href).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeSqliteStorage(db: any) {
  let txDepth = 0
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const trimmed = query.trim()
        if (bindings.length === 0 && trimmed.includes(';') && trimmed.split(';').filter((s) => s.trim()).length > 1) {
          db.exec(query)
          return { toArray: () => [], raw: () => [][Symbol.iterator](), rowsRead: 0, rowsWritten: 0, [Symbol.iterator]: function* () {} }
        }
        const stmt = db.prepare(query)
        if (/^(SELECT|PRAGMA\s+table_info)/i.test(trimmed)) {
          const rows = stmt.all(...bindings)
          return {
            toArray: () => rows,
            raw: () => rows.map((r: Record<string, unknown>) => Object.values(r))[Symbol.iterator](),
            rowsRead: rows.length,
            rowsWritten: 0,
            [Symbol.iterator]: () => rows[Symbol.iterator](),
          }
        }
        const info = stmt.run(...bindings)
        return { toArray: () => [], raw: () => [][Symbol.iterator](), rowsRead: 0, rowsWritten: Number(info.changes ?? 0), [Symbol.iterator]: function* () {} }
      },
    },
    transactionSync<T>(fn: () => T): T {
      const nested = txDepth > 0
      const sp = `sp_${txDepth++}`
      db.exec(nested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE')
      try { const o = fn(); db.exec(nested ? `RELEASE ${sp}` : 'COMMIT'); return o }
      catch (e) { db.exec(nested ? `ROLLBACK TO ${sp}; RELEASE ${sp}` : 'ROLLBACK'); throw e }
      finally { txDepth-- }
    },
  }
}

function makeMockBackend(sdo: any) {
  const blobs = new Map<string, { data: Buffer; contentType: string }>()
  const multiparts = new Map<string, { key: string; contentType: string; parts: Map<number, Buffer> }>()
  let blobPutCount = 0
  let blobHeadCount = 0
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const u = new URL(req.url)
    if (u.pathname.startsWith('/v1/blobs/')) {
      const key = decodeURIComponent(u.pathname.slice('/v1/blobs/'.length))
      const uploadId = u.searchParams.get('uploadId')
      if (req.method === 'HEAD') {
        blobHeadCount++
        const o = blobs.get(key)
        return o ? new Response(null, { status: 200, headers: { 'content-length': String(o.data.byteLength), 'content-type': o.contentType, etag: '"e"' } }) : new Response(null, { status: 404 })
      }
      if (req.method === 'POST' && u.searchParams.get('uploads') === '1') {
        const id = `mp-${multiparts.size + 1}`
        multiparts.set(id, { key, contentType: req.headers.get('content-type') ?? 'application/octet-stream', parts: new Map() })
        return Response.json({ uploadId: id })
      }
      if (req.method === 'POST' && uploadId && u.searchParams.get('complete') === '1') {
        const mp = multiparts.get(uploadId)!
        const { parts } = await req.json() as { parts: Array<{ partNumber: number }> }
        const full = Buffer.concat(parts.sort((a, b) => a.partNumber - b.partNumber).map((p) => mp.parts.get(p.partNumber)!))
        blobs.set(mp.key, { data: full, contentType: mp.contentType })
        multiparts.delete(uploadId)
        return new Response(null, { status: 204 })
      }
      if (req.method === 'PUT') {
        const buf = Buffer.from(await req.arrayBuffer())
        if (uploadId) {
          const pn = Number(u.searchParams.get('partNumber'))
          multiparts.get(uploadId)!.parts.set(pn, buf)
          return Response.json({ partNumber: pn, etag: `"p${pn}"` })
        }
        if (req.headers.get('if-none-match') === '*' && blobs.has(key)) return new Response(null, { status: 412 })
        blobPutCount++
        blobs.set(key, { data: buf, contentType: req.headers.get('content-type') ?? 'application/octet-stream' })
        return new Response(null, { status: 204 })
      }
      if (req.method === 'GET') {
        const o = blobs.get(key)
        if (!o) return new Response(null, { status: 404 })
        const range = req.headers.get('range')
        if (range) {
          const m = /^bytes=(\d+)-(\d+)$/.exec(range)!
          const slice = o.data.subarray(Number(m[1]), Number(m[2]) + 1)
          return new Response(slice, { status: 206 })
        }
        return new Response(o.data, { status: 200, headers: { 'content-type': o.contentType } })
      }
      if (req.method === 'DELETE') {
        if (uploadId) multiparts.delete(uploadId)
        else blobs.delete(key)
        return new Response(null, { status: 204 })
      }
    }
    return sdo.fetch(req)
  }) as typeof fetch
  return { blobs, fetchFn, getPutCount: () => blobPutCount, getHeadCount: () => blobHeadCount }
}

function makeValidPng(w = 4, h = 3): Uint8Array {
  const buf = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12)
  buf.writeUInt32BE(w, 16)
  buf.writeUInt32BE(h, 20)
  buf[24] = 8; buf[25] = 6
  return new Uint8Array(buf)
}

function makeValidGif(w = 5, h = 6): Uint8Array {
  const buf = Buffer.alloc(10)
  buf.write('GIF89a', 0)
  buf.writeUInt16LE(w, 6)
  buf.writeUInt16LE(h, 8)
  return new Uint8Array(buf)
}

function makeValidJpeg(w = 10, h = 8): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, (h >> 8) & 0xff, h & 0xff, (w >> 8) & 0xff, w & 0xff, 0x03, 0x01, 0x11, 0x00])
}

function makeValidWebpVp8x(w = 12, h = 7): Uint8Array {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0); buf.write('WEBP', 8); buf.write('VP8X', 12)
  const wm = w - 1; const hm = h - 1
  buf[24] = wm & 0xff; buf[25] = (wm >> 8) & 0xff; buf[26] = (wm >> 16) & 0xff
  buf[27] = hm & 0xff; buf[28] = (hm >> 8) & 0xff; buf[29] = (hm >> 16) & 0xff
  return new Uint8Array(buf)
}

test('All 4 S2 providers: storage-do, credentials-kv (CAS), attachment-r2 (dedup + corrupt + stream), spill-r2 (multipart + cache)', async () => {
  const { SessionDO } = await loadSessionDo()
  const db = new DatabaseSync(':memory:')
  const sdo = new SessionDO({ storage: makeSqliteStorage(db), blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn() }, {})
  const backend = makeMockBackend(sdo)
  const nativeFetch = globalThis.fetch
  globalThis.fetch = backend.fetchFn

  const spillDir = mkdtempSync(join(tmpdir(), 'dsh-spill-test-'))
  try {
    // 1. storage-do contract (including atomic >90-key deleteRecords batch + version-mismatch + closed!)
    const ctx = new Context()
    const reg = new Map<string, any>()
    ;(ctx as any).storage = { backend: { register: (n: string, b: any) => { reg.set(n, b); return () => reg.delete(n) } } }
    applyStorage(ctx, { endpoint: 'http://do' })
    const storageBackend = reg.get('do')
    const unit = await storageBackend.kv.open({ name: 'proj_cache', version: 2, tables: ['items'], hasGlobal: true })
    assert.deepEqual(await unit.loadAll(), { tables: { items: {} }, global: null })
    for (let i = 0; i < 120; i++) await unit.putRecord('items', `k_${i}`, { v: i })
    await unit.setGlobal({ ok: true })
    const snap = await unit.loadAll()
    assert.equal(Object.keys(snap.tables.items).length, 120)
    assert.deepEqual(snap.global, { ok: true })
    await unit.deleteRecords('items', Array.from({ length: 105 }, (_, i) => `k_${i}`))
    assert.equal(Object.keys((await unit.loadAll()).tables.items).length, 15)
    await unit.close()
    await assert.rejects(() => unit.loadAll(), (e: any) => e instanceof StorageError && e.code === 'closed')
    // Version mismatch rejected cleanly
    await assert.rejects(() => storageBackend.kv.open({ name: 'proj_cache', version: 99, tables: ['items'], hasGlobal: true }), (e: any) => e instanceof StorageError && e.code === 'version-mismatch')
    // Compatible version accepted
    const compat = await storageBackend.kv.open({ name: 'proj_cache', version: 3, compatibleVersions: [2], tables: ['items'], hasGlobal: true })
    await compat.close()

    // 2. credentials-kv (strongly consistent + CAS modifyRecord + masked describe + listRecords without values)
    const cCtx = new Context()
    applyCredentials(cCtx, { endpoint: 'http://do' })
    await new Promise((r) => setTimeout(r, 10))
    const ref = credentialRef('DEEPSEEK_API_KEY')
    assert.equal(await cCtx.credentials.resolve(ref), undefined)
    await cCtx.credentials.set(ref, 'sk-super-secret-value')
    assert.deepEqual(await cCtx.credentials.resolve(ref), { value: 'sk-super-secret-value', source: 'do' })
    const desc = await cCtx.credentials.describe(ref)
    assert.equal(desc.configured, true)
    assert.ok(desc.masked && !desc.masked.includes('super-secret'))
    await assert.rejects(() => cCtx.credentials.set(ref, ''))
    await cCtx.credentials.unset(ref)
    assert.equal(await cCtx.credentials.resolve(ref), undefined)

    const cKey = credentialKey('client-connection', 'browser-session')
    await cCtx.credentials.modifyRecord(cKey, async (cur) => cur ?? { kind: 'grant', payload: { secret: 's1' } })
    const listed = await cCtx.credentials.listRecords()
    assert.equal(listed.length, 1)
    assert.equal(listed[0]!.key, cKey)
    assert.equal('payload' in (listed[0] as any), false)
    assert.deepEqual(await cCtx.credentials.readRecord(cKey), { kind: 'grant', payload: { secret: 's1' } })
    await cCtx.credentials.deleteRecord(cKey)
    assert.equal(await cCtx.credentials.readRecord(cKey), undefined)

    // 3. attachment-r2 (PNG/GIF/JPEG/WebP sniffing, mismatch rejection, CAS dedup, corruption detection, streaming file)
    const aCtx = new Context()
    applyAttachments(aCtx, { endpoint: 'http://do' })
    await new Promise((r) => setTimeout(r, 10))
    const png = makeValidPng(4, 3)
    const gif = makeValidGif(5, 6)
    const jpeg = makeValidJpeg(10, 8)
    const webp = makeValidWebpVp8x(12, 7)

    await assert.rejects(() => aCtx.attachments.validateImage({ data: png, mediaType: 'image/jpeg' }), (e: any) => e instanceof AttachmentError && e.code === 'IMAGE_TYPE_MISMATCH')
    const rPng = await aCtx.attachments.saveImage({ data: png, mediaType: 'image/png', name: '../../evil.png' })
    assert.equal(rPng.width, 4); assert.equal(rPng.height, 3); assert.equal(rPng.name, 'evil.png')
    const putsBefore = backend.getPutCount()
    await aCtx.attachments.saveImage({ data: png, mediaType: 'image/png' })
    assert.equal(backend.getPutCount(), putsBefore) // 0 bytes uploaded on duplicate!
    assert.equal((await aCtx.attachments.saveImage({ data: gif, mediaType: 'image/gif' })).width, 5)
    assert.equal((await aCtx.attachments.saveImage({ data: jpeg, mediaType: 'image/jpeg' })).width, 10)
    assert.equal((await aCtx.attachments.saveImage({ data: webp, mediaType: 'image/webp' })).height, 7)
    const readPng = await aCtx.attachments.readImage(rPng)
    assert.deepEqual(readPng.data, png)
    assert.equal(aCtx.attachments.imageHostPath(rPng), undefined)
    // Corrupt stored blob -> ATTACHMENT_CORRUPT
    const hex = rPng.attachmentId.slice(7)
    backend.blobs.get(`att/v1/${hex}`)!.data = Buffer.from('corrupted')
    await assert.rejects(() => aCtx.attachments.readImage(rPng), (e: any) => e instanceof AttachmentError && e.code === 'ATTACHMENT_CORRUPT')

    // Streaming saveFileStream & readFileStream
    const payload = Buffer.from('streaming-attachment-data-1234567890')
    const fRef = await aCtx.attachments.saveFileStream({
      name: 'note.txt',
      data: (async function* () { yield payload.subarray(0, 10); yield payload.subarray(10) })(),
    })
    const outChunks: Buffer[] = []
    for await (const c of aCtx.attachments.readFileStream(fRef)) outChunks.push(Buffer.from(c))
    assert.deepEqual(Buffer.concat(outChunks), payload)
    assert.equal(fRef.attachmentId, `sha256:${createHash('sha256').update(payload).digest('hex')}`)

    // 4. spill-r2 (sanitized unique locator, warm local cache, >8 MiB multipart!)
    const sCtx = new Context()
    applySpill(sCtx, { endpoint: 'http://do', localCacheDir: spillDir })
    await new Promise((r) => setTimeout(r, 10))
    const smallSpill = await sCtx.spillStore.saveText({
      owner: { sessionId: SessionId('sess-1') },
      source: { kind: 'tool', toolName: 'bash', callId: 'c1' as any, label: 'stdout' },
      suggestedName: '../../evil.txt',
      content: 'hello-spill',
    })
    assert.ok(!smallSpill.locator.includes('..'))
    assert.notEqual(smallSpill.locator, '../../evil.txt')
    assert.equal(smallSpill.bytes, 11)
    assert.ok(smallSpill.retrievalHint.includes('/usr/local/bin/dsh-spill-get'))
    const localMatch = /Local warm cache: (\S+)\./.exec(smallSpill.retrievalHint)
    assert.ok(localMatch && readFileSync(localMatch[1]!, 'utf8') === 'hello-spill')

    const bigText = 'A'.repeat(9 * 1024 * 1024)
    const bigSpill = await sCtx.spillStore.saveText({
      owner: { sessionId: SessionId('sess-1') },
      source: { kind: 'tool', toolName: 'bash', callId: 'c2' as any, label: 'big' },
      suggestedName: 'big.log',
      content: bigText,
    })
    assert.equal(bigSpill.bytes, 9 * 1024 * 1024)
    assert.equal(backend.blobs.get(bigSpill.locator)!.data.byteLength, 9 * 1024 * 1024)
  } finally {
    globalThis.fetch = nativeFetch
    rmSync(spillDir, { recursive: true, force: true })
  }
})
