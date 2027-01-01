# dsh-cloudflare runtime

The runtime runs DSH Web in a container and stores session events, KV units, and CAS credentials in Durable Object SQLite, with attachments, oversized event spills, and incremental workspace snapshots in R2. A hardened Cloudflare Worker authenticates requests, isolates tenant origins, and forwards traffic to each user's `WorkspaceDO`. This implementation does not modify DSH source code.

The container and DSH type dependencies use `0.4.0-rc.1`. Cordis uses `4.3.0` and Schemastery uses `3.21.0`.

For full 6-axis cold benchmarks, scaling exponents, byte-identical digest checks, memory/give-up tables, and the security/concurrency audit closure matrix, see [docs/optimization-report-2027.md](../docs/optimization-report-2027.md).

## Current status

- **All 5 S2 persistence providers are implemented and locally tested** (`bundle-s2/cordis.patch.yml` wires them all):
  - `packages/session-persistence-do/`: Single-RTT lifecycle (`create`/`open`/`close`), microtask & in-flight append coalescing (`<= 2,000` events / `4 MiB`, `0 ms` artificial delay), automatic chunking past `2,000` events / `4 MiB`, idempotent 1-retry via `batchSha256` + `append_receipts`, non-overlapping lease renewal via `POST /lease/renew`, explicit `hasMore`-driven pagination, deletion reservations (`capabilities().delete = true`), and server-side atomic forks.
  - `packages/storage-do/`: Exact DSH `0.4.0-rc.1` `StorageBackend` / `KvFacet` / `KvUnit` contract over `SessionDO` SQLite with version checks and batched deletes (`<= 90` keys/stmt).
  - `packages/credentials-kv/`: Full 9-method `CredentialProvider` backed by linearizable DO SQLite CAS (`cred_refs` + versioned `cred_records`, `Cache-Control: no-store`).
  - `packages/attachment-r2/`: Content-addressed SHA-256 (`att/v1/<sha256>`) store with PNG/JPEG/WebP/GIF magic-byte & header dimension sniffing, `HEAD` deduplication, `If-None-Match: *` CAS PUT, integrity verification on read, and streaming `saveFileStream` / `readFileStream`.
  - `packages/spill-r2/`: Unique sanitized R2 spill locators, multipart uploads past `8 MiB`, `Range` reads, local cache, and `dsh-spill-get` helper.
- **SessionDO v2 engine (`worker/src/session-do.ts`):** `meta` schema version `2` (with in-place v1→v2 migration), `STRICT, WITHOUT ROWID` tables, multi-row batched `INSERT` (`<= 14` rows/stmt), R2 spill for events `> 256 KiB` (R2-PUT-first + `blob_refs` refcounts preserving forked children), zero-parse raw JSON reads via `cursor.raw()`, streaming `export.jsonl`, `POST /verify`, `GET /search`, monotonic lease fencing, and opt-in `x-dsh-metrics: 1` headers (accurate lazy-cursor `rowsRead`/`rowsWritten`).
- **Hardened Worker & Auth (`worker/src/{index,access}.ts`):** Tenant origin isolation before `/v1/*`, RFC1123 `handleOf`, full auth-header strip to container, HTML-escaped landing + CSP, strict Access RS256 JWT verification with cached `Map<kid, CryptoKey>` & `15 s`-cooldown unknown-`kid` refresh, expiring scoped v2 HMAC service tokens with dual-secret rotation (`S2_SERVICE_SECRET_PREVIOUS`), safe R2 key/traversal validation, `HEAD`/`Range` (`206`), streaming `FixedLengthStream` byte limiter (`411`/`412`), multipart R2 upload endpoints, and `405` on unsupported methods.
- **WorkspaceDO (`worker/src/workspace-do.ts`):** `ready` flag removing warm SPA probes and redundant `setInactivityTimeout` RPCs, constructor hibernation hydration + timeout re-apply + `container.monitor()`, per-authority single-flight cookie exchange, generation-fenced non-destructive app-401 handling, zero `request.clone()` OOM (`<= 256 KiB` retry buffer only), adaptive readiness backoff, and v2 service tokens bound to `containerInstanceId`.
- **Incremental workspace sync & event-driven container scripts (`worker/containers/dsh/`):**
  - `dsh-sync.mjs` (v3): Packs files `<= 1 MiB` into `<= 4 MiB` content-addressed packfiles (`cas/p/<sha256>`) and splits files `> 1 MiB` into `4 MiB` chunks (`cas/<sha256>`), removing the `25 MiB` single-PUT cap and reducing `40 B` incremental edits by `> 200×` wire bytes while keeping cold restore at `6` RPCs for 1,000 files. Includes bounded pack compaction (`MAX_LIVE_PACKS = 16`), gzipped manifest (`> 4 KiB`), `node:http`/`node:https` keep-alive agents, SHA-256 verification, traversal/symlink rejection, atomic manifest cutover, and `v: 2` / legacy `snapshot.tar.gz` fallback restore.
  - `dsh-token-watch.mjs`: Event-driven FIFO watcher replacing shell polling forks, with split-write buffering, atomic `0600` token write, token redaction, and `2 × 4 MiB` rotating log ring.
  - `entrypoint.sh`: Fast `ip` interface discovery (zero `node -e` loop forks), Cloudflare CA cert trust refresh, FIFO watcher wiring, and best-effort `SIGTERM` incremental snapshot.
  - `Dockerfile`: Multi-stage build bundling all 5 S2 providers, stripping build-only artifacts, and pre-warming portable `NODE_COMPILE_CACHE`.
- **Unverified locally (`NOT_RUN`):** Docker image build / `tests/dsh-http-e2e.mjs` / `smoke:egress` require a Docker daemon (unavailable on the benchmark host). Live Cloudflare edge deployment, real Cloudflare Access JWKS, and live Containers hibernation require production Cloudflare credentials.

## Components

| Path | Purpose |
|---|---|
| `worker/` | Worker, `SessionDO` v2, `WorkspaceDO`, auth, container image/scripts, and local smoke configs |
| `packages/session-persistence-do/` | DSH session provider over `SessionDO` v2 |
| `packages/s2-core/` | Typed Worker API client (`AbortSignal`, `S2Error.errorCode`, v2 session/R2/storage/credential APIs) |
| `packages/storage-do/` | DSH `KvUnit` storage backend over `SessionDO` SQLite |
| `packages/credentials-kv/` | 9-method linearizable CAS credential provider over `SessionDO` SQLite |
| `packages/attachment-r2/` | Content-addressed dedup + streaming attachment store over R2 |
| `packages/spill-r2/` | Range-readable + multipart spill store over R2 |
| `packages/bundle-s2/` | `cordis.patch.yml` wiring all 5 S2 providers |
| `benchmarks/bench-suite.ts` | Frozen 6-axis cold benchmark harness (`baseline.json` vs `optimized.json`) |
| `tests/` | Security, `SessionDO` 100-seed oracle, `WorkspaceDO` W1–W5 oracle, providers, sync, entrypoint, and persistence tests |
| [Local testing guide](local-testing.md) | Test scope and DSH Web API recovery test notes |

## Local checks

Install dependencies in Node 22/24, then run typecheck, unit/oracle tests, and Miniflare smoke tests:

```sh
cd runtime
corepack pnpm install --frozen-lockfile --config.auto-install-peers=false
corepack pnpm typecheck
corepack pnpm test
cd worker
XDG_CONFIG_HOME=/tmp/.config corepack pnpm smoke
XDG_CONFIG_HOME=/tmp/.config corepack pnpm smoke:full-s2
XDG_CONFIG_HOME=/tmp/.config corepack pnpm smoke:recovery
```

To reproduce the frozen 6-axis cold benchmark suite (requires Node 22+ with `--experimental-transform-types`):

```sh
cd runtime
XDG_CONFIG_HOME=/tmp/.config node --experimental-transform-types benchmarks/bench-suite.ts --arm optimized --out benchmarks/results/optimized.json
```

`smoke`, `smoke:full-s2`, and `smoke:recovery` use temporary persistence directories under `wrangler.smoke.toml` and do not need a Cloudflare account or Docker. Dev identity headers work only when `ALLOW_INSECURE_DEV=true`, no service secret is configured, no `cf-ray` header is present, and the request host is loopback.

## Container tests (requires Docker daemon)

Build and test the DSH container image from `runtime/`:

```sh
docker build -f worker/containers/dsh/Dockerfile -t dsh-cloudflare-local .
```

Run `corepack pnpm smoke:egress` from `runtime/worker` (with Docker running) to test the real `WorkspaceDO` startup path, container egress, internal `dsh.internal` interception, and service-token rejection on public routes. Do not deploy `wrangler.egress-test.toml` or `wrangler.smoke.toml`.

## Design references

The design references are `docs/dsh-cloudflare.md`, `docs/do-sqlite-schema.md`, `docs/execarm-protocol.md`, `docs/cloudflare-facts-2026-11.md`, and [docs/optimization-report-2027.md](../docs/optimization-report-2027.md).
