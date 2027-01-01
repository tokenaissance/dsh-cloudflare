import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { SessionAlreadyOwnedError, SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply } from '../packages/session-persistence-do/src/index.ts'

test('The provider advertises deletion capability and manages reservations', async () => {
  const nativeFetch = globalThis.fetch
  let deleted = false
  let released = false
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (init?.method === 'POST' && url.pathname.endsWith('/deletion-reservation')) {
      return Response.json({ epoch: 7, expiresAt: Date.now() + 30_000 })
    }
    if (init?.method === 'DELETE' && url.pathname.endsWith('/deletion-reservation')) {
      released = true
      return new Response(null, { status: 204 })
    }
    if (init?.method === 'DELETE' && url.pathname === '/v1/sessions/test-session') {
      deleted = true
      return new Response(null, { status: 204 })
    }
    if (init?.method === 'GET' && url.pathname === '/v1/sessions/test-session') {
      return deleted ? new Response(JSON.stringify({ error: 'not-found' }), { status: 404 }) : Response.json({
        id: 'test-session',
        header: { id: 'test-session', version: 4, createdAt: 1, isSeeded: false },
        nextSeq: 0,
        formatVersion: 4,
        revision: 'inc:0',
        inheritedEventCount: 0,
      })
    }
    if (init?.method === 'PUT' && url.pathname.endsWith('/lease')) {
      return Response.json({
        epoch: 1,
        nextSeq: 0,
        session: {
          id: 'test-session',
          header: { id: 'test-session', version: 4, createdAt: 1, isSeeded: false },
          nextSeq: 0,
          formatVersion: 4,
          revision: 'inc:0',
          inheritedEventCount: 0,
        },
      })
    }
    return new Response(null, { status: 204 })
  }) as typeof fetch

  try {
    const ctx = new Context()
    apply(ctx, { endpoint: 'http://localhost' })
    await setImmediate()
    const id = SessionId('test-session')
    assert.deepEqual(ctx.sessionPersistence.capabilities(), { delete: true })

    // Release leaves session intact
    const res1 = await ctx.sessionPersistence.reserveDeletion(id)
    await assert.rejects(() => ctx.sessionPersistence.open(id, 'write'), SessionAlreadyOwnedError)
    await res1.release()
    assert.equal(released, true)
    assert.equal(deleted, false)

    // Active writer blocks deletion reservation
    const w = await ctx.sessionPersistence.open(id, 'write')
    await assert.rejects(() => ctx.sessionPersistence.reserveDeletion(id), SessionAlreadyOwnedError)
    await w.close()

    // Delete removes session and makes future stat/open fail cleanly
    const res2 = await ctx.sessionPersistence.reserveDeletion(id)
    await res2.delete()
    assert.equal(deleted, true)
    await assert.rejects(() => res2.delete())
    assert.equal(await ctx.sessionPersistence.stat(id), undefined)
    await assert.rejects(() => ctx.sessionPersistence.open(id, 'read'), SessionPersistenceNotFoundError)
  } finally {
    globalThis.fetch = nativeFetch
  }
})
