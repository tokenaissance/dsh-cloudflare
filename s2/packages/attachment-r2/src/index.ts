/**
 * `ctx.attachments` provider over R2. `imageHostPath`/`fileHostPath` stay
 * undefined (not host-file-backed) — the UI must fetch through the Worker.
 * @module @tokenaissance/dsh-attachment-r2
 */
import { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentLimits, ImageAttachmentRef, SaveImageAttachment, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import { S2Client } from '@tokenaissance/dsh-s2-core'

export const name = 'attachment-r2'

export class R2AttachmentStore extends AttachmentStore {
  constructor(ctx: Context, private readonly client: S2Client, readonly imageLimits: ImageAttachmentLimits) {
    super(ctx)
  }

  async validateImage(_input: SaveImageAttachment): Promise<void> {
    // TODO: decode/limits check (reuse admission helpers from dsh-attachment).
  }

  async saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    // TODO: content-addressed PUT to R2 via the Worker; return a durable ref.
    throw new Error('TODO: saveImage')
  }

  async readImage(_ref: ImageAttachmentRef, _signal?: AbortSignal): Promise<StoredImageAttachment> {
    // TODO: GET from R2 via the Worker.
    throw new Error('TODO: readImage')
  }
}

export default R2AttachmentStore
