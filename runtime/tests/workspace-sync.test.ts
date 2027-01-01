import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CONTAINER_DIR = resolve(__dirname, '..', 'worker', 'containers', 'dsh')
const SYNC_BIN = join(CONTAINER_DIR, 'dsh-sync.mjs')

function sha256(buf: Buffer | string) {
  return createHash('sha256').update(buf).digest('hex')
}

function hashTree(root: string): string {
  const entries: string[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) {
        const st = statSync(full)
        entries.push(`${relative(root, full)}:${st.mode & 0o777}:${sha256(readFileSync(full))}`)
      }
    }
  }
  walk(root)
  return sha256(entries.join('\n'))
}

function decodeManifest(buf: Buffer) {
  const text = buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
    ? gunzipSync(buf).toString('utf8')
    : buf.toString('utf8')
  return JSON.parse(text)
}

function runSync(mode: 'snapshot' | 'restore', endpoint: string, wsDir: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SYNC_BIN, mode], {
      env: { ...process.env, DSH_S2_ENDPOINT: endpoint, DSH_S2_TOKEN: 'tok', DSH_S2_WORKSPACE: wsDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => { stdout += c.toString() })
    child.stderr.on('data', (c) => { stderr += c.toString() })
    child.once('exit', (code) => resolve({ status: code, stdout, stderr }))
  })
}

test('dsh-sync.mjs: v3 packfiles, O(change) 40B edit < 1% bytes, >25 MiB chunked file, bounded compaction, v2 compat, crash safety, traversal rejection', async () => {
  const store = new Map<string, Buffer>()
  let failPutPattern: RegExp | null = null
  let getCount = 0
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const key = decodeURIComponent(url.pathname.replace(/^\/v1\/blobs\//, ''))
    if (req.method === 'HEAD') {
      const o = store.get(key)
      res.writeHead(o ? 200 : 404, o ? { 'content-length': String(o.byteLength), etag: '"e"' } : undefined)
      res.end(); return
    }
    if (req.method === 'PUT') {
      if (failPutPattern && failPutPattern.test(key)) { res.writeHead(500); res.end('boom'); return }
      if (req.headers['if-none-match'] === '*' && store.has(key)) { res.writeHead(412); res.end(); return }
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        store.set(key, Buffer.concat(chunks))
        res.writeHead(204); res.end()
      })
      return
    }
    if (req.method === 'GET') {
      getCount++
      const o = store.get(key)
      if (!o) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-length': String(o.byteLength) })
      res.end(o); return
    }
    res.writeHead(404); res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  const wsDir = mkdtempSync(join(tmpdir(), 'dsh-sync-ws-'))
  const rsDir = mkdtempSync(join(tmpdir(), 'dsh-sync-rs-'))
  const rsCompactDir = mkdtempSync(join(tmpdir(), 'dsh-sync-compact-'))
  const rsV2Dir = mkdtempSync(join(tmpdir(), 'dsh-sync-v2-'))
  try {
    // Seed 200 files x 20 KiB = 4 MiB + 1 large 28 MiB file (total ~32 MiB > 25 MiB cap!)
    for (let i = 0; i < 200; i++) {
      const d = join(wsDir, `d${i % 10}`)
      mkdirSync(d, { recursive: true })
      const b = Buffer.alloc(20 * 1024, (i * 31) & 0xff)
      writeFileSync(join(d, `f${i}.bin`), b)
    }
    const big = Buffer.alloc(28 * 1024 * 1024)
    for (let i = 0; i < big.length; i += 4096) big.writeUInt32LE(i, i)
    writeFileSync(join(wsDir, 'big-28m.bin'), big)
    // Safe relative symlink inside workspace
    symlinkSync('d0/f0.bin', join(wsDir, 'link-ok'))
    // Escaping symlink (MUST be ignored on snapshot)
    symlinkSync('/etc/passwd', join(wsDir, 'link-bad'))

    // 1. Initial full snapshot (> 25 MiB succeeds, small files packed into v3 packs!)
    const snap1 = await runSync('snapshot', endpoint, wsDir)
    assert.equal(snap1.status, 0, snap1.stderr)
    const stats1 = JSON.parse(snap1.stdout.trim())
    assert.equal(stats1.v, 3)
    assert.ok(stats1.packs <= 2, `expected <= 2 packs for 200x20KiB files, got ${stats1.packs}`)
    const manifestBefore = store.get('workspace/manifest.json')!

    // 2. Single 40B edit -> uploadedBytes is tiny (< 1% of 32 MiB!)
    writeFileSync(join(wsDir, 'd0', 'f0.bin'), Buffer.from('X'.repeat(40)))
    const expectedHash = hashTree(wsDir)
    const snap2 = await runSync('snapshot', endpoint, wsDir)
    assert.equal(snap2.status, 0, snap2.stderr)
    const stats2 = JSON.parse(snap2.stdout.trim())
    assert.equal(stats2.uploadedBlobs, 1)
    assert.ok(stats2.uploadedBytes < stats2.totalBytes * 0.01, `expected <1% uploaded, got ${stats2.uploadedBytes}/${stats2.totalBytes}`)
    const manifestAfter = store.get('workspace/manifest.json')!

    // 3. Mid-upload failure leaves previous manifest intact!
    writeFileSync(join(wsDir, 'd1', 'f1.bin'), Buffer.from('CRASH_NEW_CONTENT'))
    failPutPattern = /^cas\//
    const snapFail = await runSync('snapshot', endpoint, wsDir)
    assert.notEqual(snapFail.status, 0)
    assert.deepEqual(store.get('workspace/manifest.json')!, manifestAfter)
    assert.equal(Buffer.compare(manifestBefore, manifestAfter) !== 0, true)
    failPutPattern = null

    // 4. Cold restore into empty directory: <= 12 total HTTP GETs (packfile batching!), byte-identical tree!
    writeFileSync(join(rsDir, 'stale.txt'), 'remove-me')
    getCount = 0
    const rs = await runSync('restore', endpoint, rsDir)
    assert.equal(rs.status, 0, rs.stderr)
    assert.ok(getCount <= 12, `expected <= 12 GETs for packed cold restore, got ${getCount}`)
    assert.equal(hashTree(rsDir), expectedHash)
    assert.equal(readdirSync(rsDir).includes('stale.txt'), false)
    assert.equal(readdirSync(rsDir).includes('link-bad'), false)

    // 5. 20 sequential edits trigger bounded compaction so pk.length <= 16 and restore stays byte-identical!
    for (let i = 0; i < 20; i++) {
      writeFileSync(join(wsDir, 'd0', `f${i}.bin`), Buffer.from(`edit-${i}-payload`))
      const s = await runSync('snapshot', endpoint, wsDir)
      assert.equal(s.status, 0, s.stderr)
    }
    const compactedManifest = decodeManifest(store.get('workspace/manifest.json')!)
    assert.equal(compactedManifest.v, 3)
    assert.ok(compactedManifest.pk.length <= 16, `expected <= 16 live packs after compaction, got ${compactedManifest.pk.length}`)
    const expectedCompactedHash = hashTree(wsDir)
    const rsCompact = await runSync('restore', endpoint, rsCompactDir)
    assert.equal(rsCompact.status, 0, rsCompact.stderr)
    assert.equal(hashTree(rsCompactDir), expectedCompactedHash)

    // 6. Legacy v2 manifest restore remains supported
    const legacyContent = Buffer.from('legacy-v2-content')
    const legacyHash = sha256(legacyContent)
    store.set(`cas/${legacyHash}`, legacyContent)
    store.set('workspace/manifest.json', Buffer.from(JSON.stringify({ v: 2, f: [{ p: 'legacy.txt', m: 0o644, s: legacyContent.byteLength, h: legacyHash }] })))
    const rsV2 = await runSync('restore', endpoint, rsV2Dir)
    assert.equal(rsV2.status, 0, rsV2.stderr)
    assert.deepEqual(readFileSync(join(rsV2Dir, 'legacy.txt')), legacyContent)

    // 7. Reject malicious manifest with .. path traversal
    store.set('workspace/manifest.json', Buffer.from(JSON.stringify({ v: 3, pk: [], ps: [], f: [{ p: '../escape.txt', m: 0o644, s: 1, h: '0'.repeat(64) }] })))
    const rsBad = await runSync('restore', endpoint, rsDir)
    assert.notEqual(rsBad.status, 0)
    assert.match(rsBad.stderr, /unsafe path/)

    // 8. Reject pack slice exceeding bounds
    store.set('workspace/manifest.json', Buffer.from(JSON.stringify({ v: 3, pk: ['a'.repeat(64)], ps: [4], f: [{ p: 'bad.txt', m: 0o644, s: 10, h: 'b'.repeat(64), k: 0, o: 0, l: 10 }] })))
    const rsOob = await runSync('restore', endpoint, rsDir)
    assert.notEqual(rsOob.status, 0)
    assert.match(rsOob.stderr, /exceeds bounds/)
  } finally {
    server.close()
    rmSync(wsDir, { recursive: true, force: true })
    rmSync(rsDir, { recursive: true, force: true })
    rmSync(rsCompactDir, { recursive: true, force: true })
    rmSync(rsV2Dir, { recursive: true, force: true })
  }
})
