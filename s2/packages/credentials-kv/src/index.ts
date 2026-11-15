/**
 * `ctx.credentials` provider over Worker Secrets / DO KV. Secrets never enter the container.
 * @module @tokenaissance/dsh-credentials-kv
 */
import { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { Context } from '@deepseek-ai/cordis'
import { S2Client } from '@tokenaissance/dsh-s2-core'

export const name = 'credentials-kv'

export class KvCredentialProvider extends CredentialProvider {
  constructor(ctx: Context, private readonly client: S2Client, private readonly namespace = 'credentials') {
    super(ctx, 'credentials')
  }

  /** TODO: resolve an env-style ref to a secret via the Worker. */
  async resolve(_ref: never): Promise<never> {
    throw new Error('TODO: resolve')
  }

  async describe(_ref: never): Promise<never> { throw new Error('TODO: describe') }
  async set(_ref: never, _value: string): Promise<void> { throw new Error('TODO: set') }
  async unset(_ref: never): Promise<void> { throw new Error('TODO: unset') }
  async readRecord(_key: never): Promise<never> { throw new Error('TODO: readRecord') }
  async describeRecord(_key: never): Promise<never> { throw new Error('TODO: describeRecord') }
  async listRecords(): Promise<never> { throw new Error('TODO: listRecords') }
  async modifyRecord(_key: never, _mutate: never): Promise<never> { throw new Error('TODO: modifyRecord') }
  async deleteRecord(_key: never): Promise<void> { throw new Error('TODO: deleteRecord') }
}

export default KvCredentialProvider
