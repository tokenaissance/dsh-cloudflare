/**
 * Minimal `node:timers/promises` shim for the Worker bundle.
 *
 * The Worker runs with `compatibility_flags = ["nodejs_compat"]` and only uses
 * `scheduler.wait`. Pulling in `@types/node` here would clash with the
 * Workers global types (`Request`, `Response`, `fetch`, ...), so declare the
 * one export the Worker needs instead.
 */
declare module 'node:timers/promises' {
  export const scheduler: {
    wait(delay: number, value?: void, options?: { signal?: AbortSignal }): Promise<void>
  }
}
