import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { apply } from '../packages/session-persistence-do/src/index.ts'

test('The provider refuses session deletion', async () => {
  const ctx = new Context()
  apply(ctx, { endpoint: 'http://localhost' })
  await setImmediate()
  assert.deepEqual(ctx.sessionPersistence.capabilities(), { delete: false })
  await assert.rejects(ctx.sessionPersistence.reserveDeletion('test-session' as never), (error: unknown) => {
    assert.ok(error instanceof HarnessError)
    assert.equal(error.code, 'SESSION_DELETE_UNSUPPORTED')
    return true
  })
})
