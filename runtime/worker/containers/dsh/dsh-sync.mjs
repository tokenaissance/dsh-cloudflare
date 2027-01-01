#!/usr/bin/env node
/**
 * Content-addressed incremental workspace sync for dsh-cloudflare (Macro M1).
 *
 * - Unit of change: 4 MiB content-addressed chunks (`cas/<sha256>`).
 * - Eliminates the 25 MiB single-PUT cliff and O(workspace) full tar uploads.
 * - Atomically writes compact `workspace/manifest.json` LAST (mid-upload crash
 *   leaves previous snapshot intact).
 * - Verifies SHA-256 of every restored chunk and strictly rejects path
 *   traversal (`..`, leading `/`, `\`, NUL) and escaping symlinks.
 * - Falls back safely to validated legacy `workspace/snapshot.tar.gz` restore.
 * - Optional profile restore (`profile/cordis.patch.yml`).
 */
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const CHUNK_BYTES = 4 * 1024 * 1024
const CONCURRENCY = 4
const MANIFEST_KEY = 'workspace/manifest.json'
const LEGACY_TAR_KEY = 'workspace/snapshot.tar.gz'
const PROFILE_PATCH_KEY = 'profile/cordis.patch.yml'
const SKIP_NAMES = new Set(['.dsh-sync-tmp'])

function requireEnv(name) {
  const val = process.env[name]
  if (!val) throw new Error(`dsh-sync: ${name} is required`)
  return val
}

function encodeKey(key) {
  return key.split('/').filter(Boolean).map(encodeURIComponent).join('/')
}

function isSafeRelativePath(rel) {
  if (!rel || typeof rel !== 'string') return false
  if (rel.includes('\0') || rel.includes('\\')) return false
  if (isAbsolute(rel) || rel.startsWith('/')) return false
  const parts = rel.split('/')
  for (const p of parts) {
    if (!p || p === '.' || p === '..') return false
  }
  return true
}

function isSafeSymlinkTarget(wsDir, linkRelPath, target) {
  if (!target || typeof target !== 'string' || target.includes('\0')) return false
  if (isAbsolute(target)) return false
  const linkDir = dirname(join(wsDir, linkRelPath))
  const resolved = resolve(linkDir, target)
  const rel = relative(wsDir, resolved)
  return !rel.startsWith('..') && !isAbsolute(rel)
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

async function runPool(items, limit, fn) {
  let idx = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = idx++
      if (i >= items.length) break
      await fn(items[i], i)
    }
  })
  await Promise.all(workers)
}

function makeHttp(endpoint, token) {
  const base = endpoint.replace(/\/+$/, '')
  const authHeaders = token ? { authorization: `Bearer ${token}` } : {}

  async function req(method, key, options = {}) {
    const url = `${base}/v1/blobs/${encodeKey(key)}`
    const retries = options.retries ?? 2
    let lastErr
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(url, {
          method,
          headers: { ...authHeaders, ...(options.headers ?? {}) },
          body: options.body,
          signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 60_000),
        })
        if (res.status >= 500 && attempt < retries) {
          await res.body?.cancel().catch(() => {})
          await delay(200 * (attempt + 1))
          continue
        }
        return res
      } catch (err) {
        lastErr = err
        if (attempt < retries) {
          await delay(200 * (attempt + 1))
          continue
        }
      }
    }
    throw lastErr
  }

  return { req }
}

function hashAndChunkFile(fullPath) {
  const st = lstatSync(fullPath)
  const fd = openSync(fullPath, 'r')
  const fileHash = createHash('sha256')
  const chunks = []
  const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, st.size)))
  try {
    let offset = 0
    while (offset < st.size) {
      const toRead = Math.min(CHUNK_BYTES, st.size - offset)
      let filled = 0
      while (filled < toRead) {
        const n = readSync(fd, buf, filled, toRead - filled, offset + filled)
        if (n <= 0) break
        filled += n
      }
      const slice = buf.subarray(0, filled)
      fileHash.update(slice)
      chunks.push({ hash: sha256Hex(slice), offset, length: filled })
      offset += filled
    }
    if (st.size === 0) {
      const emptyHash = sha256Hex(Buffer.alloc(0))
      chunks.push({ hash: emptyHash, offset: 0, length: 0 })
    }
  } finally {
    closeSync(fd)
  }
  return {
    size: st.size,
    mode: st.mode & 0o777,
    sha256: fileHash.digest('hex'),
    chunks,
  }
}

function readChunkFromFile(fullPath, offset, length) {
  if (length === 0) return Buffer.alloc(0)
  const fd = openSync(fullPath, 'r')
  const buf = Buffer.allocUnsafe(length)
  try {
    let filled = 0
    while (filled < length) {
      const n = readSync(fd, buf, filled, length - filled, offset + filled)
      if (n <= 0) break
      filled += n
    }
    return buf.subarray(0, filled)
  } finally {
    closeSync(fd)
  }
}

function walkWorkspace(wsDir) {
  const files = []
  const symlinks = []
  function walk(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (SKIP_NAMES.has(entry.name)) continue
      const full = join(dir, entry.name)
      const rel = relative(wsDir, full).split(sep).join('/')
      if (!isSafeRelativePath(rel)) continue
      const st = lstatSync(full)
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isSymbolicLink()) {
        const target = readlinkSync(full)
        if (isSafeSymlinkTarget(wsDir, rel, target)) {
          symlinks.push({ p: rel, t: target })
        }
      } else if (st.isFile()) {
        files.push({ rel, full })
      }
    }
  }
  if (existsSync(wsDir)) walk(wsDir)
  return { files, symlinks }
}

async function cmdSnapshot(wsDir, http) {
  const t0 = performance.now()
  // Fetch previous manifest to skip uploading already-known CAS chunks (0 extra HEADs!)
  const knownHashes = new Set()
  const prevRes = await http.req('GET', MANIFEST_KEY)
  if (prevRes.status === 200) {
    try {
      const prev = await prevRes.json()
      if (prev && prev.v === 2 && Array.isArray(prev.f)) {
        for (const f of prev.f) {
          if (typeof f.h === 'string') knownHashes.add(f.h)
          if (Array.isArray(f.c)) for (const ch of f.c) knownHashes.add(ch)
        }
      }
    } catch { /* treat corrupt previous manifest as empty */ }
  } else {
    await prevRes.body?.cancel().catch(() => {})
  }

  const { files, symlinks } = walkWorkspace(wsDir)
  const manifestFiles = []
  const chunkSources = new Map() // hash -> { full, offset, length }
  let totalBytes = 0

  for (const file of files) {
    const info = hashAndChunkFile(file.full)
    totalBytes += info.size
    const chunkHashes = info.chunks.map((c) => {
      if (!knownHashes.has(c.hash) && !chunkSources.has(c.hash)) {
        chunkSources.set(c.hash, { full: file.full, offset: c.offset, length: c.length })
      }
      return c.hash
    })
    const entry = {
      p: file.rel,
      m: info.mode,
      s: info.size,
      h: info.sha256,
    }
    if (chunkHashes.length > 1 || chunkHashes[0] !== info.sha256) {
      entry.c = chunkHashes
    }
    manifestFiles.push(entry)
  }

  // Upload ONLY missing CAS chunks with bounded concurrency (<= 4)
  const candidates = [...chunkSources.entries()]
  let uploadedBlobs = 0
  let skippedBlobs = 0
  let uploadedBytes = 0
  await runPool(candidates, CONCURRENCY, async ([hash, src]) => {
    const key = `cas/${hash}`
    const head = await http.req('HEAD', key)
    await head.body?.cancel().catch(() => {})
    if (head.status === 200) {
      skippedBlobs++
      return
    }
    const data = readChunkFromFile(src.full, src.offset, src.length)
    const put = await http.req('PUT', key, {
      body: data,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(data.byteLength),
        'if-none-match': '*',
      },
    })
    await put.body?.cancel().catch(() => {})
    if (put.status === 412) {
      skippedBlobs++
      return
    }
    if (!put.ok) throw new Error(`dsh-sync: failed uploading ${key} (${put.status})`)
    uploadedBlobs++
    uploadedBytes += data.byteLength
  })

  // Atomically publish manifest LAST so partial uploads never corrupt the prior snapshot
  const manifest = { v: 2, f: manifestFiles, ...(symlinks.length > 0 ? { l: symlinks } : {}) }
  const manifestBuf = Buffer.from(JSON.stringify(manifest))
  const mRes = await http.req('PUT', MANIFEST_KEY, {
    body: manifestBuf,
    headers: {
      'content-type': 'application/json',
      'content-length': String(manifestBuf.byteLength),
    },
  })
  await mRes.body?.cancel().catch(() => {})
  if (!mRes.ok) throw new Error(`dsh-sync: failed uploading manifest (${mRes.status})`)
  uploadedBytes += manifestBuf.byteLength

  const elapsedMs = Math.round(performance.now() - t0)
  console.log(JSON.stringify({
    op: 'snapshot',
    files: manifestFiles.length,
    symlinks: symlinks.length,
    uploadedBlobs,
    skippedBlobs: skippedBlobs + knownHashes.size,
    uploadedBytes,
    totalBytes,
    manifestBytes: manifestBuf.byteLength,
    elapsedMs,
  }))
}

function validateLegacyTar(tarPath) {
  const list = spawnSync('tar', ['-tvzf', tarPath], { encoding: 'utf8' })
  if (list.status !== 0) throw new Error(`dsh-restore: invalid legacy tarball: ${list.stderr}`)
  for (const line of list.stdout.split('\n')) {
    if (!line.trim()) continue
    const typeChar = line[0]
    if (typeChar === 'b' || typeChar === 'c' || typeChar === 'p' || typeChar === 'h') {
      throw new Error(`dsh-restore: disallowed tar entry type "${typeChar}"`)
    }
    const fields = line.trim().split(/\s+/)
    // Extract path (after timestamp column; handle symlinks "name -> target")
    const arrowIdx = line.indexOf(' -> ')
    const rawPath = arrowIdx >= 0
      ? line.slice(line.lastIndexOf(' ', arrowIdx - 1) + 1, arrowIdx)
      : fields[fields.length - 1]
    const clean = rawPath.replace(/^\.\//, '').replace(/\/+$/, '')
    if (clean === '' || clean === '.') continue
    if (isAbsolute(rawPath) || rawPath.startsWith('/') || clean.split('/').includes('..')) {
      throw new Error(`dsh-restore: tar path traversal blocked: "${rawPath}"`)
    }
    if (typeChar === 'l') {
      const target = arrowIdx >= 0 ? line.slice(arrowIdx + 4).trim() : ''
      if (!target || isAbsolute(target) || normalize(join(dirname(clean), target)).startsWith('..')) {
        throw new Error(`dsh-restore: escaping tar symlink blocked: "${rawPath}" -> "${target}"`)
      }
    }
  }
}

async function restoreLegacyTar(wsDir, http) {
  const res = await http.req('GET', LEGACY_TAR_KEY)
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {})
    console.log('dsh-restore: no workspace snapshot')
    return false
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`dsh-restore: request failed (${res.status})`)
  }
  mkdirSync(wsDir, { recursive: true })
  const tmpFile = join(wsDir, `.dsh-sync-legacy-${randomBytes(6).toString('hex')}.tar.gz`)
  try {
    const buf = Buffer.from(await res.arrayBuffer())
    writeFileSync(tmpFile, buf)
    validateLegacyTar(tmpFile)
    const ex = spawnSync('tar', ['--no-same-owner', '--no-same-permissions', '--no-overwrite-dir', '-xzf', tmpFile, '-C', wsDir], { encoding: 'utf8' })
    if (ex.status !== 0) throw new Error(`dsh-restore: tar extract failed: ${ex.stderr}`)
    console.log('dsh-restore: restored legacy snapshot.tar.gz')
    return true
  } finally {
    rmSync(tmpFile, { force: true })
  }
}

async function restoreProfilePatch(http) {
  const home = process.env.HOME
  if (!home) return
  try {
    const res = await http.req('GET', PROFILE_PATCH_KEY, { retries: 1, timeoutMs: 10_000 })
    if (res.status === 404) { await res.body?.cancel().catch(() => {}); return }
    if (!res.ok) { await res.body?.cancel().catch(() => {}); return }
    const content = Buffer.from(await res.arrayBuffer())
    const profileDir = join(home, '.dsh', 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    const tmp = join(profileDir, `.cordis.patch.yml.${randomBytes(4).toString('hex')}`)
    writeFileSync(tmp, content, { mode: 0o600 })
    renameSync(tmp, join(profileDir, 'cordis.patch.yml'))
  } catch {
    // Optional profile restore must not block workspace boot
  }
}

async function cmdRestore(wsDir, http) {
  const t0 = performance.now()
  const res = await http.req('GET', MANIFEST_KEY)
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {})
    await restoreLegacyTar(wsDir, http)
    await restoreProfilePatch(http)
    return
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`dsh-restore: manifest fetch failed (${res.status})`)
  }
  const manifest = await res.json()
  if (!manifest || manifest.v !== 2 || !Array.isArray(manifest.f)) {
    throw new Error('dsh-restore: invalid manifest format')
  }

  // Validate ALL manifest entries before mutating the workspace!
  const expectedPaths = new Set()
  for (const f of manifest.f) {
    if (!isSafeRelativePath(f.p)) throw new Error(`dsh-restore: unsafe path "${f.p}"`)
    if (typeof f.h !== 'string' || !/^[a-f0-9]{64}$/.test(f.h)) throw new Error(`dsh-restore: invalid sha256 for "${f.p}"`)
    if (f.c !== undefined) {
      if (!Array.isArray(f.c) || !f.c.every((h) => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h))) {
        throw new Error(`dsh-restore: invalid chunk hashes for "${f.p}"`)
      }
    }
    expectedPaths.add(f.p)
  }
  for (const l of manifest.l ?? []) {
    if (!isSafeRelativePath(l.p) || !isSafeSymlinkTarget(wsDir, l.p, l.t)) {
      throw new Error(`dsh-restore: unsafe symlink "${l.p}" -> "${l.t}"`)
    }
    expectedPaths.add(l.p)
  }

  mkdirSync(wsDir, { recursive: true })
  const tempDir = join(wsDir, '.dsh-sync-tmp')
  mkdirSync(tempDir, { recursive: true })
  let downloadedBytes = 0
  let skippedFiles = 0
  let restoredFiles = 0

  try {
    // Restore files with bounded concurrency; skip files whose local SHA-256 already matches
    await runPool(manifest.f, CONCURRENCY, async (entry) => {
      const targetPath = join(wsDir, entry.p)
      if (existsSync(targetPath)) {
        try {
          const st = lstatSync(targetPath)
          if (st.isFile() && st.size === entry.s) {
            const localInfo = hashAndChunkFile(targetPath)
            if (localInfo.sha256 === entry.h) {
              if (typeof entry.m === 'number') chmodSync(targetPath, entry.m & 0o777)
              skippedFiles++
              return
            }
          }
        } catch { /* re-download */ }
      }

      const chunkHashes = entry.c ?? [entry.h]
      mkdirSync(dirname(targetPath), { recursive: true })
      const stagePath = join(dirname(targetPath), `.dsh-tmp-${randomBytes(6).toString('hex')}`)
      const fd = openSync(stagePath, 'w', typeof entry.m === 'number' ? (entry.m & 0o777) : 0o644)
      const fullHash = createHash('sha256')
      try {
        for (const ch of chunkHashes) {
          const r = await http.req('GET', `cas/${ch}`)
          if (!r.ok) {
            await r.body?.cancel().catch(() => {})
            throw new Error(`dsh-restore: missing chunk cas/${ch} (${r.status})`)
          }
          const data = Buffer.from(await r.arrayBuffer())
          downloadedBytes += data.byteLength
          if (sha256Hex(data) !== ch) {
            throw new Error(`dsh-restore: chunk integrity mismatch for cas/${ch}`)
          }
          fullHash.update(data)
          writeFileSync(fd, data)
        }
      } catch (err) {
        closeSync(fd)
        rmSync(stagePath, { force: true })
        throw err
      }
      closeSync(fd)
      const actualHash = fullHash.digest('hex')
      if (actualHash !== entry.h) {
        rmSync(stagePath, { force: true })
        throw new Error(`dsh-restore: file integrity mismatch for "${entry.p}"`)
      }
      if (typeof entry.m === 'number') chmodSync(stagePath, entry.m & 0o777)
      renameSync(stagePath, targetPath)
      restoredFiles++
    })

    // Restore validated relative symlinks
    for (const l of manifest.l ?? []) {
      const targetPath = join(wsDir, l.p)
      mkdirSync(dirname(targetPath), { recursive: true })
      try { unlinkSync(targetPath) } catch { /* absent */ }
      symlinkSync(l.t, targetPath)
    }

    // Remove stale files/symlinks not present in the manifest
    const existing = walkWorkspace(wsDir)
    for (const f of existing.files) {
      if (!expectedPaths.has(f.rel)) rmSync(f.full, { force: true })
    }
    for (const l of existing.symlinks) {
      if (!expectedPaths.has(l.p)) rmSync(join(wsDir, l.p), { force: true })
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }

  await restoreProfilePatch(http)
  const elapsedMs = Math.round(performance.now() - t0)
  console.log(JSON.stringify({
    op: 'restore',
    restoredFiles,
    skippedFiles,
    downloadedBytes,
    elapsedMs,
  }))
}

async function main() {
  const mode = process.argv[2]
  if (mode !== 'snapshot' && mode !== 'restore') {
    throw new Error('Usage: dsh-sync.mjs <snapshot|restore>')
  }
  const endpoint = requireEnv('DSH_S2_ENDPOINT')
  const token = requireEnv('DSH_S2_TOKEN')
  const wsDir = resolve(process.env.DSH_S2_WORKSPACE ?? '/workspace')
  const http = makeHttp(endpoint, token)
  if (mode === 'snapshot') await cmdSnapshot(wsDir, http)
  else await cmdRestore(wsDir, http)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
