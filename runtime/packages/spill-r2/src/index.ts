/**
 * `ctx.spillStore` provider over R2.
 *
 * Persists oversized text verbatim using single-PUT (<= 8 MiB) or R2 multipart
 * (> 8 MiB — zero 25 MiB cap), derives a unique collision-free key from
 * `suggestedName` (never equal to `suggestedName`), optionally caches locally
 * under `/tmp/dsh-spill` (0600 inside 0700 dir), and returns an actionable
 * retrievalHint pointing to `/usr/local/bin/dsh-spill-get <locator>`.
 * @module @tokenaissance/dsh-spill-r2
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SpillLocator, SpillStore, type SaveTextSpill, type SpillRef } from '@deepseek-ai/dsh-spill'
import { S2Client } from '@tokenaissance/dsh-s2-core'

const encoder = new TextEncoder()
const LOCAL_CACHE_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_LOCAL_CACHE_DIR = '/tmp/dsh-spill'

export interface Config {
  endpoint: string
  token?: string
  localCacheDir?: string
}

export const name = 'spill-r2'

function sanitizeSegment(raw: string, fallback: string): string {
  const leaf = raw.split(/[\\/]/).pop() ?? fallback
  const cleaned = leaf.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '')
  return cleaned.length > 0 ? cleaned.slice(0, 96) : fallback
}

export class R2SpillStore extends SpillStore {
  private readonly cacheDir: string

  constructor(ctx: Context, private readonly client: S2Client, localCacheDir = DEFAULT_LOCAL_CACHE_DIR) {
    super(ctx)
    this.cacheDir = localCacheDir
  }

  async saveText(input: SaveTextSpill): Promise<SpillRef> {
    const safeSession = sanitizeSegment(input.owner.sessionId, 'session')
    const safeName = sanitizeSegment(input.suggestedName, 'spill.txt')
    // Always collision-free and strictly distinct from suggestedName
    const uniqueName = `${crypto.randomUUID()}-${safeName}`
    const key = `spill/${safeSession}/${uniqueName}`
    const bytes = encoder.encode(input.content)

    if (bytes.byteLength > 8 * 1024 * 1024) {
      await this.client.putBlobMultipart(key, bytes, 'text/plain; charset=utf-8')
    } else {
      await this.client.putBlob(key, bytes, 'text/plain; charset=utf-8')
    }

    // Best-effort local cache so tools can inspect immediately on warm containers
    let localNote = ''
    if (bytes.byteLength <= LOCAL_CACHE_MAX_BYTES) {
      try {
        const dir = join(this.cacheDir, safeSession)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const localPath = join(dir, uniqueName)
        await writeFile(localPath, bytes, { mode: 0o600 })
        localNote = ` Local warm cache: ${localPath}.`
      } catch {
        // R2 write already succeeded; local cache is purely optional.
      }
    }

    return {
      locator: SpillLocator(key),
      bytes: bytes.byteLength,
      retrievalHint: `Read via "/usr/local/bin/dsh-spill-get ${key}" (supports --start <byte> --end <byte> range reads).${localNote}`,
    }
  }
}

export function apply(ctx: Context, config: Config): void {
  if (!config?.endpoint) throw new Error('spill-r2 requires config.endpoint')
  new R2SpillStore(ctx, new S2Client(config), config.localCacheDir)
}

export default R2SpillStore
