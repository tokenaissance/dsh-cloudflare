import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

test('dsh-sync.mjs: O(change) 40B edit < 1% bytes, >25 MiB chunked file, byte-identical restore, mid-upload crash safety, traversal rejection', async () => {
  const store = new Map<string, Buffer>()
  let failPutPattern: RegExp | null = null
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

    // 1. Initial full snapshot (> 25 MiB succeeds!)
    const snap1 = await runSync('snapshot', endpoint, wsDir)
    assert.equal(snap1.status, 0, snap1.stderr)
    const manifestBefore = store.get('workspace/manifest.json')!.toString('utf8')

    // 2. Single 40B edit -> uploadedBytes is tiny (< 1% of 32 MiB!)
    writeFileSync(join(wsDir, 'd0', 'f0.bin'), Buffer.from('X'.repeat(40)))
    const expectedHash = hashTree(wsDir)
    const snap2 = await runSync('snapshot', endpoint, wsDir)
    assert.equal(snap2.status, 0, snap2.stderr)
    const stats2 = JSON.parse(snap2.stdout.trim())
    assert.equal(stats2.uploadedBlobs, 1)
    assert.ok(stats2.uploadedBytes < stats2.totalBytes * 0.01, `expected <1% uploaded, got ${stats2.uploadedBytes}/${stats2.totalBytes}`)
    const manifestAfter = store.get('workspace/manifest.json')!.toString('utf8')

    // 3. Mid-upload failure leaves previous manifest intact!
    writeFileSync(join(wsDir, 'd1', 'f1.bin'), Buffer.from('CRASH_NEW_CONTENT'))
    failPutPattern = /^cas\//
    const snapFail = await runSync('snapshot', endpoint, wsDir)
    assert.notEqual(snapFail.status, 0)
    assert.equal(store.get('workspace/manifest.json')!.toString('utf8'), manifestAfter)
    assert.notEqual(manifestBefore, manifestAfter)
    failPutPattern = null

    // 4. Cold restore into empty directory produces byte-identical tree + excludes escaping symlink!
    writeFileSync(join(rsDir, 'stale.txt'), 'remove-me')
    const rs = await runSync('restore', endpoint, rsDir)
    assert.equal(rs.status, 0, rs.stderr)
    assert.equal(hashTree(rsDir), expectedHash)
    assert.equal(readdirSync(rsDir).includes('stale.txt'), false)
    assert.equal(readdirSync(rsDir).includes('link-bad'), false)

    // 5. Reject malicious manifest with .. path traversal
    store.set('workspace/manifest.json', Buffer.from(JSON.stringify({ v: 2, f: [{ p: '../escape.txt', m: 0o644, s: 1, h: '0'.repeat(64) }] })))
    const rsBad = await runSync('restore', endpoint, rsDir)
    assert.notEqual(rsBad.status, 0)
    assert.match(rsBad.stderr, /unsafe path/)
  } finally {
    server.close()
    rmSync(wsDir, { recursive: true, force: true })
    rmSync(rsDir, { recursive: true, force: true })
  }
})
