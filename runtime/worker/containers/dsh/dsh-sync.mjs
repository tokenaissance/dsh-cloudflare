#!/usr/bin/env node
/**
 * Content-addressed incremental workspace sync for dsh-cloudflare (Macro M1 v3).
 *
 * - Small files (<= 1 MiB) are packed into <= 4 MiB content-addressed packfiles
 *   (`cas/p/<packSha256>`) so cold restore is O(bytes / 4 MiB) RPCs instead of
 *   O(files) RPCs, while single edits still upload O(change).
 * - Large files (> 1 MiB) are split into 4 MiB content-addressed chunks
 *   (`cas/<sha256>`), eliminating the 25 MiB single-PUT cliff.
 * - Bounded pack compaction: once >= 16 live packs are referenced, sparse/tiny
 *   packs (< 1 MiB live or < 50% utilized) are merged into new packs so pack
 *   count stays bounded across long edit histories.
 * - Uses native `node:http`/`node:https` with shared keep-alive agents (<= 4
 *   sockets), strict `content-length`, and direct conditional PUT
 *   (`if-none-match: *`, accepting 200/204/412 with zero wasted HEAD pre-checks).
 * - Compact `v: 3` manifest (gzipped when > 4 KiB) is published LAST so
 *   mid-upload crashes leave the prior snapshot intact.
 * - Backwards-compatible reads for `v: 2` manifests and validated legacy
 *   `workspace/snapshot.tar.gz` archives.
 */
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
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
import { gunzipSync, gzipSync } from 'node:zlib'

const CHUNK_BYTES = 4 * 1024 * 1024
const PACK_MAX_FILE_BYTES = 1024 * 1024
const PACK_TARGET_BYTES = 4 * 1024 * 1024
const MAX_LIVE_PACKS = 16
const COMPACT_MIN_LIVE_BYTES = 1024 * 1024
const MANIFEST_GZIP_THRESHOLD = 4096
const CONCURRENCY = 4
const MANIFEST_KEY = 'workspace/manifest.json'
const LEGACY_TAR_KEY = 'workspace/snapshot.tar.gz'
const PROFILE_PATCH_KEY = 'profile/cordis.patch.yml'
const SKIP_NAMES = new Set(['.dsh-sync-tmp'])
const HEX64_RE = /^[a-f0-9]{64}$/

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

function isGzip(buf) {
  return buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
}

function decodeManifestBuffer(raw) {
  const text = isGzip(raw) ? gunzipSync(raw).toString('utf8') : raw.toString('utf8')
  return JSON.parse(text)
}

async function runPool(items, limit, fn) {
  if (items.length === 0) return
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

function makeHttpClient(endpoint, token) {
  const baseUrl = new URL(endpoint.endsWith('/') ? endpoint : `${endpoint}/`)
  const isHttps = baseUrl.protocol === 'https:'
  const mod = isHttps ? https : http
  const agent = new mod.Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: CONCURRENCY,
    maxFreeSockets: CONCURRENCY,
  })
  const basePath = baseUrl.pathname.replace(/\/+$/, '')

  function reqOnce(method, key, body, headers, timeoutMs) {
    return new Promise((resolvePromise, rejectPromise) => {
      const reqHeaders = {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(headers ?? {}),
      }
      if (body !== undefined && body !== null) {
        reqHeaders['content-length'] = String(body.byteLength)
      }
      const path = `${basePath}/v1/blobs/${encodeKey(key)}`
      const r = mod.request(
        {
          protocol: baseUrl.protocol,
          hostname: baseUrl.hostname,
          port: baseUrl.port || (isHttps ? 443 : 80),
          path,
          method,
          headers: reqHeaders,
          agent,
        },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            resolvePromise({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            })
          })
          res.on('error', rejectPromise)
        },
      )
      r.setTimeout(timeoutMs, () => {
        r.destroy(new Error(`dsh-sync: request timeout after ${timeoutMs}ms (${method} ${key})`))
      })
      r.on('error', rejectPromise)
      if (body !== undefined && body !== null && body.byteLength > 0) r.write(body)
      r.end()
    })
  }

  async function req(method, key, options = {}) {
    const retries = options.retries ?? 2
    const timeoutMs = options.timeoutMs ?? 60_000
    let lastErr
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await reqOnce(method, key, options.body, options.headers, timeoutMs)
        if (res.status >= 500 && attempt < retries) {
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

  function close() {
    agent.destroy()
  }

  return { req, close }
}

function readExactFile(fullPath, size, sharedBuf) {
  if (size === 0) return Buffer.alloc(0)
  const target = sharedBuf && size <= sharedBuf.byteLength ? sharedBuf.subarray(0, size) : Buffer.allocUnsafe(size)
  const fd = openSync(fullPath, 'r')
  try {
    let filled = 0
    while (filled < size) {
      const n = readSync(fd, target, filled, size - filled, filled)
      if (n <= 0) break
      filled += n
    }
    return target.subarray(0, filled)
  } finally {
    closeSync(fd)
  }
}

function hashFileChunked(fullPath, size, sharedBuf) {
  const fd = openSync(fullPath, 'r')
  const fileHash = createHash('sha256')
  const chunks = []
  try {
    if (size === 0) {
      const emptyHash = sha256Hex(Buffer.alloc(0))
      chunks.push({ hash: emptyHash, offset: 0, length: 0 })
      return { sha256: emptyHash, chunks }
    }
    let offset = 0
    while (offset < size) {
      const toRead = Math.min(CHUNK_BYTES, size - offset)
      let filled = 0
      while (filled < toRead) {
        const n = readSync(fd, sharedBuf, filled, toRead - filled, offset + filled)
        if (n <= 0) break
        filled += n
      }
      const slice = sharedBuf.subarray(0, filled)
      fileHash.update(slice)
      chunks.push({ hash: sha256Hex(slice), offset, length: filled })
      offset += filled
    }
  } finally {
    closeSync(fd)
  }
  return { sha256: fileHash.digest('hex'), chunks }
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
        files.push({ rel, full, size: st.size, mode: st.mode & 0o777 })
      }
    }
  }
  if (existsSync(wsDir)) walk(wsDir)
  return { files, symlinks }
}

async function putCasIfAbsent(client, key, body) {
  const put = await client.req('PUT', key, {
    body,
    headers: {
      'content-type': 'application/octet-stream',
      'if-none-match': '*',
    },
  })
  if (put.status === 412) return false
  if (put.status < 200 || put.status >= 300) {
    throw new Error(`dsh-sync: failed uploading ${key} (${put.status})`)
  }
  return true
}

function buildPacks(newSmallChunks, sharedBuf) {
  // Deterministic sorted order by hash so identical edit sets produce identical pack hashes.
  const entries = [...newSmallChunks.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const packs = [] // { hash, buf, size }
  const locations = new Map() // fileHash -> { pkHash, o, l }

  let batch = []
  let batchBytes = 0
  const flush = () => {
    if (batch.length === 0) return
    const packBuf = Buffer.allocUnsafe(batchBytes)
    let off = 0
    const placed = []
    for (const item of batch) {
      const data = readExactFile(item.full, item.length, sharedBuf)
      if (data.byteLength !== item.length) {
        throw new Error(`dsh-sync: file changed while packing "${item.full}"`)
      }
      data.copy(packBuf, off)
      placed.push({ hash: item.hash, o: off, l: data.byteLength })
      off += data.byteLength
    }
    const pkHash = sha256Hex(packBuf)
    packs.push({ hash: pkHash, buf: packBuf, size: packBuf.byteLength })
    for (const p of placed) {
      locations.set(p.hash, { pkHash, o: p.o, l: p.l })
    }
    batch = []
    batchBytes = 0
  }

  for (const [hash, src] of entries) {
    if (batch.length > 0 && batchBytes + src.length > PACK_TARGET_BYTES) {
      flush()
    }
    batch.push({ hash, full: src.full, length: src.length })
    batchBytes += src.length
  }
  flush()
  return { packs, locations }
}

async function cmdSnapshot(wsDir, client) {
  const t0 = performance.now()
  const sharedBuf = Buffer.allocUnsafe(CHUNK_BYTES)

  // Fetch previous manifest (1 GET) to reuse already-uploaded packs and chunks.
  const knownStandalone = new Set()
  const knownPacked = new Map() // fileHash -> { pkHash, o, l }
  const prevPackSizes = new Map() // pkHash -> size
  const prevRes = await client.req('GET', MANIFEST_KEY)
  if (prevRes.status === 200) {
    try {
      const prev = decodeManifestBuffer(prevRes.body)
      if (prev && prev.v === 2 && Array.isArray(prev.f)) {
        for (const f of prev.f) {
          if (typeof f.h === 'string' && HEX64_RE.test(f.h)) knownStandalone.add(f.h)
          if (Array.isArray(f.c)) {
            for (const ch of f.c) {
              if (typeof ch === 'string' && HEX64_RE.test(ch)) knownStandalone.add(ch)
            }
          }
        }
      } else if (prev && prev.v === 3 && Array.isArray(prev.pk) && Array.isArray(prev.ps) && Array.isArray(prev.f)) {
        for (let i = 0; i < prev.pk.length; i++) {
          const pkHash = prev.pk[i]
          const pkSize = prev.ps[i]
          if (typeof pkHash === 'string' && HEX64_RE.test(pkHash) && Number.isSafeInteger(pkSize) && pkSize >= 0) {
            prevPackSizes.set(pkHash, pkSize)
          }
        }
        for (const f of prev.f) {
          if (typeof f.h !== 'string' || !HEX64_RE.test(f.h)) continue
          if (Number.isInteger(f.k) && f.k >= 0 && f.k < prev.pk.length && Number.isSafeInteger(f.o) && Number.isSafeInteger(f.l)) {
            const pkHash = prev.pk[f.k]
            if (prevPackSizes.has(pkHash) && !knownPacked.has(f.h)) {
              knownPacked.set(f.h, { pkHash, o: f.o, l: f.l })
            }
          } else if (Array.isArray(f.c)) {
            for (const ch of f.c) {
              if (typeof ch === 'string' && HEX64_RE.test(ch)) knownStandalone.add(ch)
            }
          } else {
            knownStandalone.add(f.h)
          }
        }
      }
    } catch {
      // Corrupt previous manifest is treated as empty so snapshot self-heals.
    }
  } else if (prevRes.status !== 404) {
    throw new Error(`dsh-sync: failed fetching previous manifest (${prevRes.status})`)
  }

  const { files, symlinks } = walkWorkspace(wsDir)
  const records = []
  const newSmallChunks = new Map() // fileHash -> { full, length }
  const newLargeChunks = new Map() // chunkHash -> { full, offset, length }
  const liveBytesByPack = new Map() // pkHash -> bytes
  let totalBytes = 0
  let reusedCount = 0

  for (const file of files) {
    totalBytes += file.size
    if (file.size <= PACK_MAX_FILE_BYTES) {
      const data = readExactFile(file.full, file.size, sharedBuf)
      const h = sha256Hex(data)
      const packed = knownPacked.get(h)
      if (packed && packed.l === data.byteLength) {
        records.push({ kind: 'packed', p: file.rel, m: file.mode, s: data.byteLength, h, full: file.full, loc: packed })
        liveBytesByPack.set(packed.pkHash, (liveBytesByPack.get(packed.pkHash) ?? 0) + data.byteLength)
        reusedCount++
      } else if (knownStandalone.has(h)) {
        records.push({ kind: 'standalone', p: file.rel, m: file.mode, s: data.byteLength, h, chunks: [h] })
        reusedCount++
      } else {
        records.push({ kind: 'new-packed', p: file.rel, m: file.mode, s: data.byteLength, h, full: file.full })
        if (!newSmallChunks.has(h)) newSmallChunks.set(h, { full: file.full, length: data.byteLength })
      }
    } else {
      const info = hashFileChunked(file.full, file.size, sharedBuf)
      const chunkHashes = info.chunks.map((c) => {
        if (!knownStandalone.has(c.hash) && !newLargeChunks.has(c.hash)) {
          newLargeChunks.set(c.hash, { full: file.full, offset: c.offset, length: c.length })
        } else {
          reusedCount++
        }
        return c.hash
      })
      records.push({ kind: 'standalone', p: file.rel, m: file.mode, s: file.size, h: info.sha256, chunks: chunkHashes })
    }
  }

  // Bounded pack compaction: once >= MAX_LIVE_PACKS are referenced, repack sparse/tiny packs.
  let compactedPacks = 0
  if (liveBytesByPack.size >= MAX_LIVE_PACKS) {
    const compactSet = new Set()
    for (const [pkHash, liveBytes] of liveBytesByPack.entries()) {
      const pkSize = prevPackSizes.get(pkHash) ?? liveBytes
      if (liveBytes < COMPACT_MIN_LIVE_BYTES || liveBytes < pkSize * 0.5) {
        compactSet.add(pkHash)
      }
    }
    if (compactSet.size > 0) {
      compactedPacks = compactSet.size
      for (const rec of records) {
        if (rec.kind === 'packed' && compactSet.has(rec.loc.pkHash)) {
          rec.kind = 'new-packed'
          delete rec.loc
          if (!newSmallChunks.has(rec.h)) {
            newSmallChunks.set(rec.h, { full: rec.full, length: rec.s })
          }
        }
      }
    }
  }

  const { packs, locations: newPackLocations } = buildPacks(newSmallChunks, sharedBuf)

  // Upload new packs and standalone chunks directly with `if-none-match: *` (0 wasted HEADs).
  const uploadTasks = []
  for (const pk of packs) uploadTasks.push({ kind: 'pack', key: `cas/p/${pk.hash}`, buf: pk.buf })
  for (const [ch, src] of newLargeChunks.entries()) uploadTasks.push({ kind: 'chunk', key: `cas/${ch}`, src })

  let uploadedBlobs = 0
  let skippedBlobs = reusedCount
  let uploadedBytes = 0
  await runPool(uploadTasks, CONCURRENCY, async (task) => {
    const body = task.kind === 'pack' ? task.buf : readChunkFromFile(task.src.full, task.src.offset, task.src.length)
    const uploaded = await putCasIfAbsent(client, task.key, body)
    if (uploaded) {
      uploadedBlobs++
      uploadedBytes += body.byteLength
    } else {
      skippedBlobs++
    }
  })

  // Build compact v: 3 manifest referencing only live packs.
  const pkList = []
  const psList = []
  const pkIndex = new Map()
  const ensurePackIdx = (pkHash, size) => {
    let idx = pkIndex.get(pkHash)
    if (idx === undefined) {
      idx = pkList.length
      pkIndex.set(pkHash, idx)
      pkList.push(pkHash)
      psList.push(size)
    }
    return idx
  }
  const newPackSizes = new Map(packs.map((p) => [p.hash, p.size]))

  const manifestFiles = records.map((rec) => {
    if (rec.kind === 'packed') {
      const idx = ensurePackIdx(rec.loc.pkHash, prevPackSizes.get(rec.loc.pkHash) ?? rec.loc.o + rec.loc.l)
      return { p: rec.p, m: rec.m, s: rec.s, h: rec.h, k: idx, o: rec.loc.o, l: rec.loc.l }
    }
    if (rec.kind === 'new-packed') {
      const loc = newPackLocations.get(rec.h)
      const idx = ensurePackIdx(loc.pkHash, newPackSizes.get(loc.pkHash) ?? loc.o + loc.l)
      return { p: rec.p, m: rec.m, s: rec.s, h: rec.h, k: idx, o: loc.o, l: loc.l }
    }
    const entry = { p: rec.p, m: rec.m, s: rec.s, h: rec.h }
    if (rec.chunks.length > 1 || rec.chunks[0] !== rec.h) {
      entry.c = rec.chunks
    }
    return entry
  })

  const manifest = { v: 3, pk: pkList, ps: psList, f: manifestFiles, ...(symlinks.length > 0 ? { l: symlinks } : {}) }
  const rawJson = Buffer.from(JSON.stringify(manifest))
  const compressed = rawJson.byteLength > MANIFEST_GZIP_THRESHOLD
  const manifestBuf = compressed ? gzipSync(rawJson, { level: 1 }) : rawJson
  const mRes = await client.req('PUT', MANIFEST_KEY, {
    body: manifestBuf,
    headers: {
      'content-type': compressed ? 'application/octet-stream' : 'application/json',
    },
  })
  if (mRes.status < 200 || mRes.status >= 300) {
    throw new Error(`dsh-sync: failed uploading manifest (${mRes.status})`)
  }
  uploadedBytes += manifestBuf.byteLength

  const elapsedMs = Math.round(performance.now() - t0)
  console.log(JSON.stringify({
    op: 'snapshot',
    v: 3,
    files: manifestFiles.length,
    symlinks: symlinks.length,
    packs: pkList.length,
    newPacks: packs.length,
    compactedPacks,
    uploadedBlobs,
    skippedBlobs,
    uploadedBytes,
    totalBytes,
    manifestBytes: manifestBuf.byteLength,
    manifestGzipped: compressed,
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

async function restoreLegacyTar(wsDir, client) {
  const res = await client.req('GET', LEGACY_TAR_KEY)
  if (res.status === 404) {
    console.log('dsh-restore: no workspace snapshot')
    return false
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`dsh-restore: request failed (${res.status})`)
  }
  mkdirSync(wsDir, { recursive: true })
  const tmpFile = join(wsDir, `.dsh-sync-legacy-${randomBytes(6).toString('hex')}.tar.gz`)
  try {
    writeFileSync(tmpFile, res.body)
    validateLegacyTar(tmpFile)
    const ex = spawnSync('tar', ['--no-same-owner', '--no-same-permissions', '--no-overwrite-dir', '-xzf', tmpFile, '-C', wsDir], { encoding: 'utf8' })
    if (ex.status !== 0) throw new Error(`dsh-restore: tar extract failed: ${ex.stderr}`)
    console.log('dsh-restore: restored legacy snapshot.tar.gz')
    return true
  } finally {
    rmSync(tmpFile, { force: true })
  }
}

async function restoreProfilePatch(client) {
  const home = process.env.HOME
  if (!home) return
  try {
    const res = await client.req('GET', PROFILE_PATCH_KEY, { retries: 1, timeoutMs: 10_000 })
    if (res.status !== 200) return
    const profileDir = join(home, '.dsh', 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    const tmp = join(profileDir, `.cordis.patch.yml.${randomBytes(4).toString('hex')}`)
    writeFileSync(tmp, res.body, { mode: 0o600 })
    renameSync(tmp, join(profileDir, 'cordis.patch.yml'))
  } catch {
    // Optional profile restore must not block workspace boot
  }
}

function validateManifest(manifest, wsDir) {
  if (!manifest || (manifest.v !== 2 && manifest.v !== 3) || !Array.isArray(manifest.f)) {
    throw new Error('dsh-restore: invalid manifest format')
  }
  if (manifest.v === 3) {
    if (!Array.isArray(manifest.pk) || !Array.isArray(manifest.ps) || manifest.pk.length !== manifest.ps.length) {
      throw new Error('dsh-restore: invalid manifest pack table')
    }
    for (let i = 0; i < manifest.pk.length; i++) {
      if (typeof manifest.pk[i] !== 'string' || !HEX64_RE.test(manifest.pk[i])) {
        throw new Error(`dsh-restore: invalid pack hash at index ${i}`)
      }
      if (!Number.isSafeInteger(manifest.ps[i]) || manifest.ps[i] < 0) {
        throw new Error(`dsh-restore: invalid pack size at index ${i}`)
      }
    }
  }
  const expectedPaths = new Set()
  for (const f of manifest.f) {
    if (!isSafeRelativePath(f.p)) throw new Error(`dsh-restore: unsafe path "${f.p}"`)
    if (typeof f.h !== 'string' || !HEX64_RE.test(f.h)) throw new Error(`dsh-restore: invalid sha256 for "${f.p}"`)
    if (f.k !== undefined) {
      if (manifest.v !== 3) throw new Error(`dsh-restore: packed entry in v2 manifest for "${f.p}"`)
      if (!Number.isInteger(f.k) || f.k < 0 || f.k >= manifest.pk.length) {
        throw new Error(`dsh-restore: pack index out of range for "${f.p}"`)
      }
      if (!Number.isSafeInteger(f.o) || f.o < 0 || !Number.isSafeInteger(f.l) || f.l < 0) {
        throw new Error(`dsh-restore: invalid pack slice for "${f.p}"`)
      }
      if (f.o + f.l > manifest.ps[f.k] || f.l !== f.s) {
        throw new Error(`dsh-restore: pack slice exceeds bounds for "${f.p}"`)
      }
    } else if (f.c !== undefined) {
      if (!Array.isArray(f.c) || !f.c.every((h) => typeof h === 'string' && HEX64_RE.test(h))) {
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
  return expectedPaths
}

function writeAtomicVerified(targetPath, data, mode, ensureDir) {
  const parent = dirname(targetPath)
  ensureDir(parent)
  const stagePath = join(parent, `.dsh-tmp-${randomBytes(6).toString('hex')}`)
  const fileMode = typeof mode === 'number' ? (mode & 0o777) : 0o644
  try {
    writeFileSync(stagePath, data, { mode: fileMode })
    if (typeof mode === 'number') chmodSync(stagePath, fileMode)
    renameSync(stagePath, targetPath)
  } catch (err) {
    rmSync(stagePath, { force: true })
    throw err
  }
}

async function cmdRestore(wsDir, client) {
  const t0 = performance.now()
  const res = await client.req('GET', MANIFEST_KEY)
  if (res.status === 404) {
    await restoreLegacyTar(wsDir, client)
    await restoreProfilePatch(client)
    return
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`dsh-restore: manifest fetch failed (${res.status})`)
  }
  const manifest = decodeManifestBuffer(res.body)
  const expectedPaths = validateManifest(manifest, wsDir)

  mkdirSync(wsDir, { recursive: true })
  const createdDirs = new Set([wsDir])
  const ensureDir = (dir) => {
    if (createdDirs.has(dir)) return
    mkdirSync(dir, { recursive: true })
    createdDirs.add(dir)
  }

  let downloadedBytes = 0
  let skippedFiles = 0
  let restoredFiles = 0
  const sharedBuf = Buffer.allocUnsafe(CHUNK_BYTES)
  const packedByIdx = new Map() // k -> entry[]
  const standaloneEntries = []

  // Partition work: skip files already matching locally by size & SHA-256.
  for (const entry of manifest.f) {
    const targetPath = join(wsDir, entry.p)
    if (existsSync(targetPath)) {
      try {
        const st = lstatSync(targetPath)
        if (st.isFile() && st.size === entry.s) {
          const info = st.size <= PACK_MAX_FILE_BYTES
            ? { sha256: sha256Hex(readExactFile(targetPath, st.size, sharedBuf)) }
            : hashFileChunked(targetPath, st.size, sharedBuf)
          if (info.sha256 === entry.h) {
            if (typeof entry.m === 'number') chmodSync(targetPath, entry.m & 0o777)
            skippedFiles++
            continue
          }
        }
      } catch {
        // Re-download on local read error.
      }
    }
    if (entry.k !== undefined) {
      let group = packedByIdx.get(entry.k)
      if (!group) {
        group = []
        packedByIdx.set(entry.k, group)
      }
      group.push(entry)
    } else {
      standaloneEntries.push(entry)
    }
  }

  // Restore packed files: download each referenced pack ONCE in parallel!
  const packJobs = [...packedByIdx.entries()]
  await runPool(packJobs, CONCURRENCY, async ([k, group]) => {
    const pkHash = manifest.pk[k]
    const r = await client.req('GET', `cas/p/${pkHash}`)
    if (r.status < 200 || r.status >= 300) {
      throw new Error(`dsh-restore: missing pack cas/p/${pkHash} (${r.status})`)
    }
    const packBuf = r.body
    downloadedBytes += packBuf.byteLength
    if (sha256Hex(packBuf) !== pkHash) {
      throw new Error(`dsh-restore: pack integrity mismatch for cas/p/${pkHash}`)
    }
    for (const entry of group) {
      const slice = packBuf.subarray(entry.o, entry.o + entry.l)
      if (slice.byteLength !== entry.s || sha256Hex(slice) !== entry.h) {
        throw new Error(`dsh-restore: file integrity mismatch in pack for "${entry.p}"`)
      }
      writeAtomicVerified(join(wsDir, entry.p), slice, entry.m, ensureDir)
      restoredFiles++
    }
  })

  // Restore standalone / multi-chunk files (v3 large files and v2 manifests).
  await runPool(standaloneEntries, CONCURRENCY, async (entry) => {
    const targetPath = join(wsDir, entry.p)
    const parent = dirname(targetPath)
    ensureDir(parent)
    const chunkHashes = entry.c ?? [entry.h]
    const stagePath = join(parent, `.dsh-tmp-${randomBytes(6).toString('hex')}`)
    const fileMode = typeof entry.m === 'number' ? (entry.m & 0o777) : 0o644
    const fd = openSync(stagePath, 'w', fileMode)
    const fullHash = createHash('sha256')
    try {
      for (const ch of chunkHashes) {
        const r = await client.req('GET', `cas/${ch}`)
        if (r.status < 200 || r.status >= 300) {
          throw new Error(`dsh-restore: missing chunk cas/${ch} (${r.status})`)
        }
        downloadedBytes += r.body.byteLength
        if (sha256Hex(r.body) !== ch) {
          throw new Error(`dsh-restore: chunk integrity mismatch for cas/${ch}`)
        }
        fullHash.update(r.body)
        writeFileSync(fd, r.body)
      }
    } catch (err) {
      closeSync(fd)
      rmSync(stagePath, { force: true })
      throw err
    }
    closeSync(fd)
    if (fullHash.digest('hex') !== entry.h) {
      rmSync(stagePath, { force: true })
      throw new Error(`dsh-restore: file integrity mismatch for "${entry.p}"`)
    }
    if (typeof entry.m === 'number') chmodSync(stagePath, fileMode)
    renameSync(stagePath, targetPath)
    restoredFiles++
  })

  // Restore validated relative symlinks
  for (const l of manifest.l ?? []) {
    const targetPath = join(wsDir, l.p)
    ensureDir(dirname(targetPath))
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

  await restoreProfilePatch(client)
  const elapsedMs = Math.round(performance.now() - t0)
  console.log(JSON.stringify({
    op: 'restore',
    v: manifest.v,
    restoredFiles,
    skippedFiles,
    packsFetched: packJobs.length,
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
  const client = makeHttpClient(endpoint, token)
  try {
    if (mode === 'snapshot') await cmdSnapshot(wsDir, client)
    else await cmdRestore(wsDir, client)
  } finally {
    client.close()
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
