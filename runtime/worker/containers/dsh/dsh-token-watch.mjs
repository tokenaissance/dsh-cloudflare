#!/usr/bin/env node
/**
 * Event-driven launch-token extractor & redacting log forwarder.
 *
 * Replaces the 40 forks/sec `grep | tail | sed` polling loop in entrypoint.sh:
 * - Buffers partial write() chunks until newline-terminated complete lines.
 * - Matches `[?&]token=([A-Za-z0-9_-]{32,})` (never captures truncated tokens).
 * - Writes token atomically (mode 0600 temp file + renameSync) so WorkspaceDO
 *   never observes a torn read.
 * - Redacts `token=...` -> `token=***` before forwarding logs to stdout (and
 *   optional bounded 2 x 4 MiB rotating log ring if DSH_LOG_FILE is set).
 */
import { appendFileSync, openSync, renameSync, statSync, writeSync, closeSync, rmSync } from 'node:fs'

const TOKEN_FILE = process.env.DSH_TOKEN_FILE ?? '/tmp/dsh-token'
const LOG_FILE = process.env.DSH_LOG_FILE ?? ''
const MAX_LOG_BYTES = 4 * 1024 * 1024
const TOKEN_LINE_RE = /[?&]token=([A-Za-z0-9_-]{32,})/g
const REDACT_RE = /([?&]token=)[A-Za-z0-9_-]+/g

let lastToken = ''
let remainder = ''
let logBytes = 0

if (LOG_FILE) {
  try { logBytes = statSync(LOG_FILE).size } catch { logBytes = 0 }
}

function writeTokenAtomic(token) {
  if (!token || token === lastToken) return
  const tmp = `${TOKEN_FILE}.tmp.${process.pid}`
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeSync(fd, token)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, TOKEN_FILE)
  lastToken = token
}

function emitLog(line) {
  const safe = line.replace(REDACT_RE, '$1***')
  process.stdout.write(`${safe}\n`)
  if (LOG_FILE) {
    const out = `${safe}\n`
    const bytes = Buffer.byteLength(out)
    if (logBytes + bytes > MAX_LOG_BYTES) {
      try { rmSync(`${LOG_FILE}.1`, { force: true }) } catch { /* ignore */ }
      try { renameSync(LOG_FILE, `${LOG_FILE}.1`) } catch { /* ignore */ }
      logBytes = 0
    }
    try {
      appendFileSync(LOG_FILE, out, { mode: 0o600 })
      logBytes += bytes
    } catch { /* disk full must not stall token extraction */ }
  }
}

function processLine(line) {
  let matched = null
  TOKEN_LINE_RE.lastIndex = 0
  let m
  while ((m = TOKEN_LINE_RE.exec(line)) !== null) {
    matched = m[1]
  }
  if (matched) writeTokenAtomic(matched)
  emitLog(line)
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  const text = remainder + chunk
  const lines = text.split('\n')
  remainder = lines.pop() ?? ''
  for (const line of lines) {
    processLine(line.endsWith('\r') ? line.slice(0, -1) : line)
  }
})
process.stdin.on('end', () => {
  if (remainder.length > 0) processLine(remainder)
})
