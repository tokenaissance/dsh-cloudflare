/**
 * `ctx.spillStore` provider over R2: oversized tool output lands in R2, the
 * model gets a locator plus retrieval guidance.
 * @module @tokenaissance/dsh-spill-r2
 */
import { SpillStore } from '@deepseek-ai/dsh-spill'
import type { Context } from '@deepseek-ai/cordis'
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill'
import { S2Client } from '@tokenaissance/dsh-s2-core'

export const name = 'spill-r2'

export class R2SpillStore extends SpillStore {
  constructor(ctx: Context, private readonly client: S2Client) {
    super(ctx)
  }

  async saveText(input: SaveTextSpill): Promise<SpillRef> {
    // TODO: PUT r2://spill/<owner>/<name>; return locator + byte length + retrieval hint.
    void input
    throw new Error('TODO: saveText')
  }
}

export default R2SpillStore
