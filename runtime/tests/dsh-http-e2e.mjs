import { readFile } from 'node:fs/promises'

const base = process.env.DSH_TEST_URL ?? 'http://127.0.0.1:8080'
const mode = process.argv[2]
const token = await readFile(process.env.DSH_TEST_TOKEN_FILE ?? '/tmp/dsh-token', 'utf8')
const unauthenticated = await fetch(`${base}/api/session/list`, { method: 'POST' })
if (unauthenticated.status !== 401) throw new Error('Unauthenticated access was not rejected.')
const login = await fetch(`${base}/?token=${encodeURIComponent(token.trim())}`, { redirect: 'manual' })
const cookie = login.headers.get('set-cookie')?.split(';', 1)[0]
if (login.status !== 303 || !cookie) throw new Error('The DSH login exchange failed.')
async function call(method, args) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', origin: new URL(base).origin },
    body: JSON.stringify({ type: 'client-request', rpcId: 'local-e2e', method, payload: { args } }),
  })
  const message = await response.json()
  if (!response.ok || !message.result?.ok) throw new Error(`DSH ${method} failed: ${JSON.stringify(message.result?.error)}`)
  return message.result.value
}
if (mode === 'create') {
  const result = await call('session/create', { request: {} })
  if (!result.sessionId) throw new Error('DSH returned no session ID.')
  console.log(result.sessionId)
} else if (mode === 'verify') {
  const id = process.argv[3]
  if (!id) throw new Error('A session ID is required.')
  const result = await call('session/list', { _request: {} })
  if (!result.items.some(item => item.sessionId === id)) throw new Error('The session was not restored.')
  console.log('DSH session recovery passed.')
} else throw new Error('Use create or verify.')
