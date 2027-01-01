import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const WATCHER_BIN = resolve(__dirname, '..', 'worker', 'containers', 'dsh', 'dsh-token-watch.mjs')

test('dsh-token-watch.mjs: handles split writes, [?&]token=, atomic 0600 file, and log redaction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tok-test-'))
  const tokenFile = join(dir, 'dsh-token')
  const logFile = join(dir, 'dsh.log')
  const secretToken = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ab'
  try {
    const child = spawn(process.execPath, [WATCHER_BIN], {
      env: { ...process.env, DSH_TOKEN_FILE: tokenFile, DSH_LOG_FILE: logFile },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    child.stdout.on('data', (c) => { stdout += c.toString() })

    // Split token across two separate write() syscalls!
    child.stdin.write('dsh web: http://10.0.0.1:8080/?foo=1&token=AbCdEfGhIj')
    await new Promise((r) => setTimeout(r, 40))
    // Must NOT have written a truncated partial token!
    assert.throws(() => readFileSync(tokenFile, 'utf8'))

    child.stdin.write('KlMnOpQrStUvWxYz0123456789-_ab\n')
    child.stdin.end()
    const code = await new Promise<number | null>((r) => child.once('exit', r))
    assert.equal(code, 0)

    // Token file exact content & 0600 permissions
    assert.equal(readFileSync(tokenFile, 'utf8'), secretToken)
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600)

    // Plaintext token NEVER appears in stdout or log file
    assert.equal(stdout.includes(secretToken), false)
    assert.match(stdout, /token=\*\*\*/)
    const logContent = readFileSync(logFile, 'utf8')
    assert.equal(logContent.includes(secretToken), false)
    assert.match(logContent, /token=\*\*\*/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
