import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply } from '../packages/session-persistence-do/src/index.ts'

const endpoint = process.env.DSH_TEST_URL
if (!endpoint) throw new Error('DSH_TEST_URL is required.')
const nativeFetch = globalThis.fetch
globalThis.fetch = (input, init) => nativeFetch(input, {
  ...init,
  headers: { ...Object.fromEntries(new Headers(init?.headers)), 'cf-access-authenticated-user-email': 'dev@example.com', 'x-dev-user': 'dev@example.com' },
})
const ctx = new Context()
apply(ctx, { endpoint })
await setImmediate()
const id = SessionId('provider-recovery')
if (process.argv[2] === 'write-crash') {
  const handle = await ctx.sessionPersistence.create({ id, version: 4, createdAt: 1, isSeeded: false })
  await handle.append([{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }] as never)
  await handle.flush()
} else if (process.argv[2] === 'read') {
  const result = await ctx.sessionPersistence.stat(id)
  assert.equal(result?.eventCount, 1)
  const handle = await ctx.sessionPersistence.open(id, 'write')
  const events = await handle.read()
  assert.equal(events.events.length, 1)
  assert.equal(events.events[0]?.type, 'turn/start')
  await handle.close()
} else {
  throw new Error('The test mode is invalid.')
}
console.log(`Session recovery ${process.argv[2]} passed.`)
