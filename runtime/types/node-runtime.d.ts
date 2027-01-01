/**
 * Minimal Node built-in declarations for container-side S2 provider packages.
 * Follows the repo convention from `node-timers.d.ts` so `@types/node` is not
 * pulled in globally (which would clash with `@cloudflare/workers-types`).
 */
declare module 'node:crypto' {
  export interface Hash {
    update(data: Uint8Array | string): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha256'): Hash
}

declare module 'node:fs/promises' {
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>
  export function writeFile(path: string, data: Uint8Array | string, options?: { mode?: number }): Promise<void>
}

declare module 'node:path' {
  export function join(...paths: string[]): string
}
