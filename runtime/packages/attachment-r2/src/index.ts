/**
 * `ctx.attachments` provider over R2.
 *
 * - Fail-closed magic-byte sniffing & header dimension parsing for PNG, JPEG,
 *   WebP (VP8/VP8L/VP8X), and GIF (87a/89a) without native dependencies.
 * - Content-addressed SHA-256 keys (`att/v1/<sha256>`) with HEAD deduplication
 *   (0 bytes uploaded on duplicate saves) and `If-None-Match: *` CAS PUT.
 * - Full digest, byte-length, mediaType, and dimension verification on read.
 * - Streaming `saveFile` / `saveFileStream` / `readFileStream` with zero
 *   full-file memory retention (supports arbitrary multi-hundred-MiB files).
 * - `imageHostPath` / `fileHostPath` return undefined (not host-file-backed).
 * @module @tokenaissance/dsh-attachment-r2
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  AttachmentError,
  AttachmentId,
  AttachmentStore,
  type FileAttachmentRef,
  type ImageAttachmentLimits,
  type ImageAttachmentRef,
  type ImageMediaType,
  type SaveFileAttachment,
  type SaveFileStreamAttachment,
  type SaveImageAttachment,
  type StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { S2Client, S2Error } from '@tokenaissance/dsh-s2-core'

export interface Config {
  endpoint: string
  token?: string
  imageLimits?: Partial<ImageAttachmentLimits>
}

export const DEFAULT_IMAGE_LIMITS: ImageAttachmentLimits = {
  maxImageBytes: 20 * 1024 * 1024,
  maxImagesPerMessage: 20,
  maxMessageImageBytes: 50 * 1024 * 1024,
  maxImagePixels: 64_000_000,
  maxImageDimension: 16_384,
  mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
}

export const name = 'attachment-r2'

interface SniffedImage {
  mediaType: ImageMediaType
  width: number
  height: number
}

function readUInt24LE(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << 8) | (buf[off + 2]! << 16)
}

function readUInt16LE(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << 8)
}

function readUInt16BE(buf: Uint8Array, off: number): number {
  return (buf[off]! << 8) | buf[off + 1]!
}

function readUInt32BE(buf: Uint8Array, off: number): number {
  return ((buf[off]! << 24) | (buf[off + 1]! << 16) | (buf[off + 2]! << 8) | buf[off + 3]!) >>> 0
}

function sniffImage(data: Uint8Array): SniffedImage | null {
  if (data.byteLength < 10) return null

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    data.byteLength >= 24
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
    && data[12] === 0x49 && data[13] === 0x48 && data[14] === 0x44 && data[15] === 0x52
  ) {
    const width = readUInt32BE(data, 16)
    const height = readUInt32BE(data, 20)
    return width > 0 && height > 0 ? { mediaType: 'image/png', width, height } : null
  }

  // GIF87a / GIF89a
  if (
    data.byteLength >= 10
    && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38
    && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61
  ) {
    const width = readUInt16LE(data, 6)
    const height = readUInt16LE(data, 8)
    return width > 0 && height > 0 ? { mediaType: 'image/gif', width, height } : null
  }

  // JPEG: FF D8 FF ... SOFn
  if (data.byteLength >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    let off = 2
    while (off + 4 <= data.byteLength) {
      if (data[off] !== 0xff) return null
      while (off < data.byteLength && data[off] === 0xff) off++
      if (off >= data.byteLength) return null
      const marker = data[off++]!
      if (marker === 0xd9 || marker === 0xda) return null // EOI / SOS before SOF
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (off + 2 > data.byteLength) return null
      const segLen = readUInt16BE(data, off)
      if (segLen < 2 || off + segLen > data.byteLength) return null
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      if (isSof && segLen >= 7) {
        const height = readUInt16BE(data, off + 3)
        const width = readUInt16BE(data, off + 5)
        return width > 0 && height > 0 ? { mediaType: 'image/jpeg', width, height } : null
      }
      off += segLen
    }
    return null
  }

  // WebP: RIFF....WEBP + VP8X / VP8L / VP8
  if (
    data.byteLength >= 30
    && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50
  ) {
    const chunk = String.fromCharCode(data[12]!, data[13]!, data[14]!, data[15]!)
    if (chunk === 'VP8X' && data.byteLength >= 30) {
      const width = readUInt24LE(data, 24) + 1
      const height = readUInt24LE(data, 27) + 1
      return width > 0 && height > 0 ? { mediaType: 'image/webp', width, height } : null
    }
    if (chunk === 'VP8L' && data.byteLength >= 25 && data[20] === 0x2f) {
      const b1 = data[21]!, b2 = data[22]!, b3 = data[23]!, b4 = data[24]!
      const width = 1 + (((b2 & 0x3f) << 8) | b1)
      const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6))
      return width > 0 && height > 0 ? { mediaType: 'image/webp', width, height } : null
    }
    if (chunk === 'VP8 ' && data.byteLength >= 30 && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
      const width = readUInt16LE(data, 26) & 0x3fff
      const height = readUInt16LE(data, 28) & 0x3fff
      return width > 0 && height > 0 ? { mediaType: 'image/webp', width, height } : null
    }
  }

  return null
}

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function sanitizeDisplayName(name?: string): string {
  const leaf = (name ?? 'file').split(/[\\/]/).pop() ?? 'file'
  const cleaned = leaf.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '')
  return cleaned.length > 0 ? cleaned.slice(0, 128) : 'file'
}

function blobKeyFor(attachmentId: string, prefix: 'att' | 'file'): string {
  const m = /^sha256:([a-f0-9]{64})$/.exec(attachmentId)
  if (!m) throw new AttachmentError(`Invalid attachment id "${attachmentId}".`, 'INVALID_ATTACHMENT_REF')
  return `${prefix}/v1/${m[1]}`
}

export class R2AttachmentStore extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits

  constructor(ctx: Context, private readonly client: S2Client, imageLimits?: Partial<ImageAttachmentLimits>) {
    super(ctx)
    this.imageLimits = {
      ...DEFAULT_IMAGE_LIMITS,
      ...(imageLimits ?? {}),
      mediaTypes: imageLimits?.mediaTypes ?? DEFAULT_IMAGE_LIMITS.mediaTypes,
    }
  }

  private inspectAndValidate(input: SaveImageAttachment): SniffedImage {
    if (!this.imageLimits.mediaTypes.includes(input.mediaType)) {
      throw new AttachmentError(`Unsupported image media type "${input.mediaType}".`, 'UNSUPPORTED_IMAGE_TYPE')
    }
    if (input.data.byteLength === 0) {
      throw new AttachmentError('Image payload is empty.', 'INVALID_IMAGE')
    }
    if (input.data.byteLength > this.imageLimits.maxImageBytes) {
      throw new AttachmentError(`Image exceeds maxImageBytes (${this.imageLimits.maxImageBytes}).`, 'IMAGE_TOO_LARGE')
    }
    const sniffed = sniffImage(input.data)
    if (!sniffed) {
      throw new AttachmentError('Image bytes are invalid or unsupported.', 'INVALID_IMAGE')
    }
    if (sniffed.mediaType !== input.mediaType) {
      throw new AttachmentError(`Declared "${input.mediaType}" does not match detected "${sniffed.mediaType}".`, 'IMAGE_TYPE_MISMATCH')
    }
    if (sniffed.width > this.imageLimits.maxImageDimension || sniffed.height > this.imageLimits.maxImageDimension) {
      throw new AttachmentError(`Image dimensions ${sniffed.width}x${sniffed.height} exceed maxImageDimension (${this.imageLimits.maxImageDimension}).`, 'IMAGE_DIMENSION_TOO_LARGE')
    }
    if (sniffed.width * sniffed.height > this.imageLimits.maxImagePixels) {
      throw new AttachmentError(`Image pixel count exceeds maxImagePixels (${this.imageLimits.maxImagePixels}).`, 'IMAGE_TOO_MANY_PIXELS')
    }
    return sniffed
  }

  async validateImage(input: SaveImageAttachment): Promise<void> {
    this.inspectAndValidate(input)
  }

  async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    const sniffed = this.inspectAndValidate(input)
    const hex = sha256Hex(input.data)
    const attachmentId = AttachmentId(`sha256:${hex}`)
    const key = `att/v1/${hex}`
    try {
      const existing = await this.client.headBlob(key)
      if (!existing) {
        await this.client.putBlob(key, input.data, sniffed.mediaType, { ifNoneMatch: true })
      }
    } catch (err) {
      throw new AttachmentError('Failed to persist image attachment.', 'ATTACHMENT_WRITE_FAILED', { cause: err })
    }
    return {
      attachmentId,
      mediaType: sniffed.mediaType,
      bytes: input.data.byteLength,
      width: sniffed.width,
      height: sniffed.height,
      ...(input.name ? { name: sanitizeDisplayName(input.name) } : {}),
    }
  }

  async readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment> {
    const key = blobKeyFor(ref.attachmentId, 'att')
    let data: Uint8Array
    try {
      data = await this.client.getBlob(key, signal)
    } catch (err) {
      signal?.throwIfAborted()
      if (err instanceof S2Error && err.status === 404) {
        throw new AttachmentError(`Attachment "${ref.attachmentId}" was not found.`, 'ATTACHMENT_NOT_FOUND', { cause: err })
      }
      throw new AttachmentError(`Failed to read attachment "${ref.attachmentId}".`, 'ATTACHMENT_READ_FAILED', { cause: err })
    }
    const actualId = `sha256:${sha256Hex(data)}`
    if (actualId !== ref.attachmentId || data.byteLength !== ref.bytes) {
      throw new AttachmentError(`Attachment "${ref.attachmentId}" integrity check failed.`, 'ATTACHMENT_CORRUPT')
    }
    const sniffed = sniffImage(data)
    if (!sniffed || sniffed.mediaType !== ref.mediaType || sniffed.width !== ref.width || sniffed.height !== ref.height) {
      throw new AttachmentError(`Attachment "${ref.attachmentId}" metadata verification failed.`, 'ATTACHMENT_CORRUPT')
    }
    return { ref, data }
  }

  imageHostPath(_ref: ImageAttachmentRef): string | undefined {
    return undefined
  }

  async saveFile(input: SaveFileAttachment): Promise<FileAttachmentRef> {
    const hex = sha256Hex(input.data)
    const attachmentId = AttachmentId(`sha256:${hex}`)
    const key = `file/v1/${hex}`
    try {
      const existing = await this.client.headBlob(key)
      if (!existing) {
        if (input.data.byteLength > 8 * 1024 * 1024) {
          await this.client.putBlobMultipart(key, input.data, 'application/octet-stream')
        } else {
          await this.client.putBlob(key, input.data, 'application/octet-stream', { ifNoneMatch: true })
        }
      }
    } catch (err) {
      throw new AttachmentError('Failed to persist file attachment.', 'ATTACHMENT_WRITE_FAILED', { cause: err })
    }
    return {
      attachmentId,
      name: sanitizeDisplayName(input.name),
      bytes: input.data.byteLength,
    }
  }

  async saveFileStream(input: SaveFileStreamAttachment): Promise<FileAttachmentRef> {
    const tempKey = `file/tmp/${crypto.randomUUID()}`
    const hash = createHash('sha256')
    let bytes = 0
    async function* hashingSource(): AsyncIterable<Uint8Array> {
      for await (const chunk of input.data) {
        input.signal?.throwIfAborted()
        hash.update(chunk)
        bytes += chunk.byteLength
        yield chunk
      }
    }
    try {
      await this.client.putBlobStream(tempKey, hashingSource(), 'application/octet-stream', { signal: input.signal })
      const hex = hash.digest('hex')
      const finalKey = `file/v1/${hex}`
      const existing = await this.client.headBlob(finalKey, input.signal)
      if (!existing) {
        const body = await this.client.getBlobStream(tempKey, input.signal)
        async function* readableToAsync(): AsyncIterable<Uint8Array> {
          const reader = body.getReader()
          try {
            while (true) {
              const { value, done } = await reader.read()
              if (done) break
              if (value) yield value
            }
          } finally { reader.releaseLock() }
        }
        await this.client.putBlobStream(finalKey, readableToAsync(), 'application/octet-stream', { signal: input.signal })
      }
      await this.client.deleteBlob(tempKey).catch(() => {})
      return {
        attachmentId: AttachmentId(`sha256:${hex}`),
        name: sanitizeDisplayName(input.name),
        bytes,
      }
    } catch (err) {
      await this.client.deleteBlob(tempKey).catch(() => {})
      input.signal?.throwIfAborted()
      throw new AttachmentError('Failed to stream file attachment.', 'ATTACHMENT_WRITE_FAILED', { cause: err })
    }
  }

  async *readFileStream(ref: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    const key = blobKeyFor(ref.attachmentId, 'file')
    let body: ReadableStream<Uint8Array>
    try {
      body = await this.client.getBlobStream(key, signal)
    } catch (err) {
      signal?.throwIfAborted()
      if (err instanceof S2Error && err.status === 404) {
        throw new AttachmentError(`File attachment "${ref.attachmentId}" was not found.`, 'ATTACHMENT_NOT_FOUND', { cause: err })
      }
      throw new AttachmentError(`Failed to read file attachment "${ref.attachmentId}".`, 'ATTACHMENT_READ_FAILED', { cause: err })
    }
    const hash = createHash('sha256')
    let bytes = 0
    const reader = body.getReader()
    try {
      while (true) {
        signal?.throwIfAborted()
        const { value, done } = await reader.read()
        if (done) break
        if (!value) continue
        hash.update(value)
        bytes += value.byteLength
        yield value
      }
    } finally {
      reader.releaseLock()
    }
    const actualId = `sha256:${hash.digest('hex')}`
    if (actualId !== ref.attachmentId || bytes !== ref.bytes) {
      throw new AttachmentError(`File attachment "${ref.attachmentId}" integrity check failed.`, 'ATTACHMENT_CORRUPT')
    }
  }

  fileHostPath(_ref: FileAttachmentRef): string | undefined {
    return undefined
  }
}

export function apply(ctx: Context, config: Config): void {
  if (!config?.endpoint) throw new Error('attachment-r2 requires config.endpoint')
  new R2AttachmentStore(ctx, new S2Client(config), config.imageLimits)
}

export default R2AttachmentStore
