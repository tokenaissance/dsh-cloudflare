# dsh-cloudflare Architecture Optimization & Audit Report (2027)

## 1. Executive Summary & Experimental Rigor

This report documents the end-to-end architecture redesign, security/concurrency hardening, persistence-provider completion, and 6-axis cold benchmark evaluation of `tokenaissance/dsh-cloudflare` on branch `opt/architecture-v2`.

- **Base commit (`main`, untouched control arm):** `cf3dbcb`
- **Frozen benchmark harness commit:** `a24b148` ([bench-suite.ts](../runtime/benchmarks/bench-suite.ts)) — verified `git diff a24b148 -- runtime/benchmarks/bench-suite.ts` is empty (`0` lines changed)
- **Measured arms:**
  - `baseline`: commit `cf3dbcb`, receipt [baseline.json](../runtime/benchmarks/results/baseline.json), timestamp `2027-01-01T11:14:47.197Z`
  - `optimized`: commit `7846442`, receipt [optimized.json](../runtime/benchmarks/results/optimized.json), timestamp `2027-01-01T11:37:23.654Z`
- **Sample policy:** 1 cold sample per arm, no resampling, no dropped or rounded rows, no weakened guarantees, no raised caps/timeouts. Each session/provider row launches a fresh cold `wrangler dev` (`workerd`) process with an empty temporary persistence directory; `B4` runs container scripts against an in-process mock R2 HTTP server enforcing a `25 MiB` single-PUT cap; `B5` runs the bundled `WorkspaceDO` and `accessUser` against mocked container/JWKS interfaces in-process.
- **Toolchain:** Node `v22.24.0` (`linux-x64`), `wrangler 4.162.0`, `workerd 1.20261113.1`, `esbuild 0.28.2`, DSH `0.4.0-rc.1`, Cordis `4.3.0`, Schemastery `3.21.0`.
- **Headline status:** `35/35 PASS` on `optimized` (vs baseline `29 PASS`, `2 FAIL` on `B2b` and `B4-snapshot-28m-cap`, `4 NOT_RUN` on unimplemented `B6` providers); **`29/29` overlapping `outputDigest` values match byte-for-byte (SHA-256, `0` mismatches)**.

### Did every metric hit 100×? (Honest summary)

No single uniform multiplier applies across all operations; improvements track the actual eliminated bottleneck:

| Metric | Baseline (`cf3dbcb`) | Optimized (`7846442`) | Factor |
| --- | ---: | ---: | ---: |
| `B4-snapshot-edit-100` `bytesSent` | `1,017,314 B` | `4,675 B` | **217.6× less** |
| `B4-snapshot-edit-1000` `bytesSent` | `10,263,661 B` | `47,907 B` | **214.2× less** |
| `B2c-burst-append-100-rtt10` RPCs | `105` | `3` | **35.0× fewer** |
| `B2c-burst-append-100-rtt10` `serverCpuMs` | `840 ms` | `30 ms` | **28.0× less** |
| `B2c-burst-append-100-rtt10` `wallMs` | `1,920.996 ms` | `77.929 ms` | **24.66× faster** |
| `B5b-proxy-cold-burst-16` `execCalls` | `16` | `1` | **16.0× fewer** |
| `B4-snapshot-edit-1000` `clientCpuMs` | `61.900 ms` | `4.067 ms` | **15.2× less** |
| `B5c-access-jwt-100` `importKeyCalls` | `100` | `0` | **100% eliminated** |
| `B5a-proxy-warm-100` `probeCalls` / `inactivityCalls` | `99` / `100` | `0` / `0` | **100% eliminated** |
| `B1-lifecycle-100-rtt0` `wallMs` / RPCs | `9,139.437 ms` / `900` | `2,477.590 ms` / `400` | **3.69× faster / 2.25× fewer** |
| `B3a-read-10000-rtt0` `wallMs` / RPCs | `179.214 ms` / `7` | `121.905 ms` / `2` | **1.47× faster / 3.50× fewer** |
| `B4-restore-1000` `wallMs` / RPCs (vs `cf3dbcb`) | `238.478 ms` / `1` | `512.344 ms` / `6` | **2.15× slower wall (loopback)** / `0.895×` CPU |

Where local loopback `wallMs` stayed higher than baseline (specifically `B4-restore-100` `62.909 ms → 152.703 ms`, `B4-restore-1000` `238.478 ms → 512.344 ms`, and `B4-snapshot-edit-100` `102.844 ms → 126.756 ms`), the report attributes the exact cause rather than hiding it: Node process cold startup plus cryptographic SHA-256 verification of every pack and extracted file plus atomic temp-file/rename writes. `B4-restore-1000` actually uses *less* client CPU (`95.628 ms → 85.540 ms`, `0.895×`) than baseline `tar -xzf`.

### Benchmark-Driven Regression Catch (`2923def` → `7846442`)

An initial cold run at commit `2923def` (still `35/35 PASS` and `29/29` digest matches) surfaced two real defects that were fixed before producing the final `7846442` receipt:

1. **`B4-restore` per-file RPC explosion (`dsh-sync.mjs` v2 → v3):** Storing every small `10 KiB` file as a separate `cas/<sha256>` object caused `B4-restore-100` to jump to `383.155 ms` / `102` RPCs and `B4-restore-1000` to regress to `2,194.505 ms` / `1,002` RPCs (`9.20×` slower than baseline). Commit `5eb36b8` introduced `<= 4 MiB` content-addressed packfiles (`cas/p/<packSha256>`), bounded pack compaction (`MAX_LIVE_PACKS = 16`), gzipped manifests (`> 4 KiB`), and `node:http`/`node:https` keep-alive agents, cutting `B4-restore-1000` from `1,002` → `6` RPCs (`2,194.505 ms` → `512.344 ms`) and `B4-snapshot-edit-1000` `bytesSent` from `113,690 B` → `47,907 B`.
2. **Lazy SQLite cursor metrics & misaligned read/write frame windows (`session-do.ts` + `session-persistence-do`):** `SessionDO.exec()` read `cursor.rowsRead` and `cursor.rowsWritten` *before* iterating the cursor, causing `workerd` to report `1` row per query (e.g., `B3a-read-10000` reported `rowsRead: 6`). Meanwhile `MAX_FRAME_EVENTS = 512` and `DEFAULT_READ_MAX_BYTES = 2 MiB` forced extra RPCs on `B2a-2000` (`7` RPCs), `B3a-10000-rtt0` (`6` RPCs, `232.511 ms`), and `B3b-500x20k` (`6` RPCs). Commit `7846442` fixed lazy cursor accounting (`execRows`/`execRun`/`recordCursor`), switched read iteration to zero-keyed-object `cursor.raw()`, added zero-alloc `utf8ByteLength()`, and aligned frame windows to `2,000` write events / `4 MiB` and `10,000` read events / `4 MiB` — dropping `B3a-10000-rtt0` to `2` RPCs / `121.905 ms` (`rowsRead: 10001`), `B2a-2000` to `4` RPCs, and `B6a-1000` `rowsRead` to `2002` (exact).

### Atomic Commit Chain (`main..opt/architecture-v2`)

| Commit | Scope |
| --- | --- |
| `a24b148` | Frozen 6-axis cold benchmark suite (`bench-suite.ts`) and `baseline.json` |
| `0054467` | Hardened Access RS256 JWT + cached JWKS `CryptoKey`s + scoped expiring v2 HMAC service tokens |
| `a1b18a8` | Worker tenant origin isolation, RFC1123 handles, auth-header strip, hardened R2 keys/HEAD/Range/multipart |
| `b5da197` | `SessionDO` v2 engine (`STRICT`/`WITHOUT ROWID`, batched inserts, R2 spill, receipts, zero-parse reads) |
| `ccb2f80` | `SessionDO` deletion reservations, atomic server-side forks, streaming JSONL export, verify, search, storage KV, CAS credentials |
| `de5bbd5` | `s2-core` headers/basePath/`AbortSignal` fixes + full v2 session/R2/storage/credential client API |
| `d005b31` | `session-persistence-do` single-RTT lifecycle, in-flight coalescing, chunking, idempotent retry, safe renewal, forks, deletion |
| `adaa347` | Implemented `storage-do`, `credentials-kv` (DO CAS), `attachment-r2` (dedup + stream), `spill-r2`, and `bundle-s2` |
| `92312a6` | `WorkspaceDO` `ready` flag, single-flight cookie exchange, non-destructive 401, zero `clone()` OOM, hibernation hydration, v2 tokens |
| `50d7d52` | Incremental `dsh-sync.mjs` (v2), event-driven `dsh-token-watch.mjs`, `dsh-spill-get`, fast `entrypoint.sh`, multi-stage `Dockerfile` |
| `2923def` | Comprehensive test suites (security, DO/Workspace oracles, providers, sync, entrypoint), `smoke-full-s2.sh`, R2 `412` deadlock fix |
| `5eb36b8` | `dsh-sync.mjs` v3 `4 MiB` packfiles, bounded compaction, gzipped manifest, `node:http` keep-alive |
| `7846442` | `SessionDO` lazy row-metrics fix, `cursor.raw()` reads, `utf8ByteLength()`, aligned `4 MiB` / `2,000`-event write / `10,000`-event read frames |

---

## 2. Swapped-Component Price Table

Every dropped-in or redesigned component changes unit costs; below are verified platform costs in Cloudflare `workerd` (`1.20261113.1`) and Miniflare:

| Boundary / Component | Baseline Mechanism & Cost | Redesigned Mechanism & Cost | Verified Limit / Pricing Driver |
| --- | --- | --- | --- |
| **DO SQLite schema & version** | Rowid tables (`sessions`, `events`, `writers`), 1-row `INSERT` per event, separate `PRAGMA` assumptions | `meta` table `schema_version = 2` (`PRAGMA user_version` unsupported in DO SQLite); `STRICT, WITHOUT ROWID` on keyed tables; batched `INSERT` (`<= 14` rows × 7 cols = `98` vars) | `SQLITE_MAX_VARIABLE_NUMBER = 100`; `WITHOUT ROWID` cuts B-tree seeks & `rowsWritten` |
| **DO durability barrier** | `POST /flush` called `storage.sync()` explicitly | Output gates commit `transactionSync()` atomically before response leaves DO; `POST /flush` verifies & touches lease without `storage.sync()` TOCTOU | Zero extra durability from `storage.sync()`, lower latency & no race window |
| **DO JSON handling** | `JSON.parse` + `JSON.stringify` of every event row on `GET /events` and `GET /sessions` | Raw SQL JSON columns concatenated directly via `cursor.raw()` (`doJsonParses: 0` on reads/lists) | Eliminates double-parse CPU & 128 MiB isolate heap spikes |
| **R2 blob uploads** | Single `PUT` capped at `25 MiB`; no `HEAD`, no `Range`, no multipart | `HEAD`, `Range` (`206`), `If-None-Match: *` (`412`), `FixedLengthStream` limiter, multipart endpoints (`> 8 MiB` spills), `4 MiB` CAS chunks & packfiles | Eliminates `413` cliff at `25 MiB`; `HEAD`/CAS dedup uploads `0 B` on duplicates |
| **Container proxy (`WorkspaceDO`)** | `setInactivityTimeout` + `GET /` probe on every warm request; unserialized `exec` on cold bursts; `request.clone()` buffering | `ready` flag (`1` HTTP call warm), single-flight `(containerGen, authority)` cookie exchange, `<= 256 KiB` retry buffer only, adaptive readiness backoff | Warm path avoids extra container control RPCs & OOM on large POSTs |
| **WebCrypto (`accessUser`)** | `crypto.subtle.importKey()` on every RS256 JWT verification | `Map<kid, CryptoKey>` cache with single-flight JWKS refresh & `15 s` cooldown on unknown `kid`; cached HMAC `CryptoKey`s for v2 tokens | `100 → 0` RSA `importKey` calls on steady-state batch |
| **Container workspace sync** | Full `tar -czf` + `curl PUT` (`O(workspace)`, fails `> 25 MiB`) | `dsh-sync.mjs` v3: `<= 4 MiB` CAS packfiles (`<= 1 MiB` files) + `4 MiB` chunked large files + gzipped manifest (`> 4 KiB`) + `node:http` keep-alive | Snapshot upload `O(change)`; restore `O(bytes / 4 MiB)` RPCs |
| **Container token watch** | Shell loop polling `grep | tail | sed` (~40 forks/s) | `dsh-token-watch.mjs` reading FIFO `/tmp/dsh-out.fifo` with split-write buffering, atomic `0600` rename, token redaction, `2 × 4 MiB` log ring | Zero polling forks; zero torn reads or leaked tokens |

---

## 3. Architectural Changes by Scale & Phase (Cause Sentences)

### Macro — Phase 1 (Free Wins: change data model/protocol, no axis worse)
- **Single-RTT session lifecycle (`b5da197`, `d005b31`):** *Lifecycle of `B1-lifecycle-100` spent `900` RPCs (`9.14 s` rtt0 / `14.92 s` rtt10) because `create`, `open('write')`, and `close` issued separate `stat`, `lease`, `flush`, and `release` calls; expected `400` RPCs.* Merged create+lease, returned `session` snapshot from `PUT /lease`, and removed redundant `flush` on `close`.
- **Zero-parse raw JSON & keyset reads (`b5da197`, `7846442`):** *Read of `B3a-read-10000` spent `7` RPCs and parsed every event in the DO because `limit=2000` lacked `hasMore` and hydrated objects; expected `2` RPCs and `0` DO JSON parses.* Added `cursor.raw()`, raw JSON string assembly, `hasMore`, and aligned `10,000`-event / `4 MiB` read pages.
- **In-flight append coalescing (`d005b31`, `7846442`):** *Burst append of `B2c-burst-append-100-rtt10` spent `105` RPCs (`1.92 s`) because overlapping `append()` calls serialized one HTTP request per call; expected `3` RPCs.* Coalesced queued/microtask appends with `0 ms` artificial delay up to `2,000` events / `4 MiB` while resolving callers strictly after DO commit.
- **`WorkspaceDO` `ready` flag & single-flight exchange (`92312a6`):** *Warm proxy of `B5a-proxy-warm-100` spent `200` `portFetchCalls`, `99` `probeCalls`, and `100` `inactivityCalls`, and cold burst `B5b-16` spent `16` `execCalls` because readiness/cookie state lacked fencing; expected `100` / `0` / `0` and `1` `execCall`.*
- **Content-addressed packed workspace sync (`50d7d52`, `5eb36b8`):** *Snapshot of `B4-snapshot-edit-1000` sent `10,263,661 B` for a `40 B` edit because `dsh-snapshot.sh` re-uploaded a full workspace tarball; expected `O(change)` (`47,907 B`).* Packing `<= 1 MiB` files into `<= 4 MiB` `cas/p/` packs kept restore RPCs at `6` instead of `1,002`.
- **Event-driven token watcher (`50d7d52`):** *Token capture spent continuous polling subprocess forks because `entrypoint.sh` ran `grep | tail | sed` on a timer; expected `0` polling forks.* Replaced with FIFO + `dsh-token-watch.mjs`.

### Micro — Phase 1 (Free Wins within existing model)
- **Batched multi-row SQLite `INSERT` (`b5da197`):** Cuts `sqlStmts` ~`14×` on bulk writes (`B2a-2000`: `158` SQL statements for `2,000` events).
- **Cached RS256 JWKS & HMAC `CryptoKey`s (`0054467`):** `B5c-access-jwt-100` `importKeyCalls` fell `100 → 0`; `B5c-10` fell `10 → 1`.
- **Zero-alloc `utf8ByteLength()` (`7846442`):** Avoids temporary `TextEncoder` `Uint8Array` allocations per event on append.
- **`node:http`/`node:https` keep-alive + zero-HEAD direct `If-None-Match: *` PUT (`5eb36b8`):** Avoids `fetch()` per-request overhead and redundant `HEAD` pre-checks during snapshot uploads (`B4-snapshot-28m-cap`: `16 → 9` RPCs).
- **Streaming R2 `FixedLengthStream` limiter & CAS `HEAD` dedup (`a1b18a8`, `adaa347`):** `B6b-attachment-dedup-10x256k` sends `262,201 B` (1 image) instead of `10×` copies.
- **Fast `ip -4 -o addr` bind check (`50d7d52`):** Removes repeated `node -e` forks during container startup.

### Phase 2 Trade-offs (Explicitly classified, priced, and bounded)
1. **R2 spill for events `> 256 KiB` (`b5da197`):** Trades an extra R2 `PUT`/`GET` on rare oversized events (plus `blob_refs` refcount tracking) to keep DO SQLite rows lean and avoid hitting isolate memory limits. Strictly R2-PUT-first (crashes leave harmless orphans, never dangling pointers).
2. **`append_receipts` table (`b5da197`):** Trades bounded SQLite storage (`<= 64` rows/session) + 1 `INSERT` and 1 bounded `DELETE` per append batch for idempotent 1-retry safety on post-commit network drops.
3. **DO SQLite linearizable CAS for credentials (`ccb2f80`, `adaa347`):** Trades Workers KV eventual edge reads for DO SQLite strong consistency + optimistic `version` CAS required by DSH's `CredentialProvider.modifyRecord` contract.
4. **Full metadata payload in `POST /sessions`, `PUT /lease`, and `GET /sessions` (`b5da197`):** Trades `+44%–+92%` small JSON response bytes (`B1-100` `bytesReceived`: `44,134 B → 65,834 B`; `B3c-200`: `39,106 B → 56,140 B`) to eliminate redundant `GET` RPCs and supply `revision`/`chainDigest`/`sizeBytes`.
5. **Bounded `4 MiB` read paging on `B3b` (`7846442`):** Trades `2 → 4` RPCs on `10 MiB` reads (`500 × 20 KiB`) to reduce `clientPeakRssBytes` (`230.9 MB → 180.7 MB`, `-21.7%`), cut `p50`/`p95` (`193.787 ms → 50.090 / 55.647 ms`), and stay safe inside `128 MiB` DO RAM.
6. **SHA-256 verification + atomic rename + bounded compaction in `dsh-sync.mjs` (`5eb36b8`):** Trades extra Node startup + CPU/disk rename cost on cold loopback restore (`B4-restore-1000`: `238.478 ms → 512.344 ms`) and occasional sparse-pack rewrites past `16` live packs for tamper-proof integrity, crash atomicity, and bounded pack count.
7. **`2 × 4 MiB` rotating log ring in `dsh-token-watch.mjs` (`50d7d52`):** Caps container stdout/stderr disk usage at `8 MiB` while preserving recent redacted logs.
8. **`NODE_COMPILE_CACHE` baked into Docker image (`50d7d52`):** Trades image disk bytes for faster cold DSH Node startup (unmeasured on host due to unavailable Docker daemon — see §11).
9. **Content-addressed CAS retention in R2 (`5eb36b8`):** Unreferenced old packs/chunks remain in R2 until explicit GC/lifecycle rules run, trading R2 storage for lock-free snapshot safety and rollback/dedup.

---

## 4. Complete 6-Axis Cold Benchmark Results (Before vs After, Raw & Relative)

All values copied verbatim from [baseline.json](../runtime/benchmarks/results/baseline.json) (`cf3dbcb`) and [optimized.json](../runtime/benchmarks/results/optimized.json) (`7846442`).
*Measurement notes:*
- `serverCpuMs` comes from `/proc/<pid>/stat` (`10 ms` tick resolution): `0 ms` means `< 10 ms` consumed within one tick, not zero CPU work.
- `B4` and `B5` run against in-process mock HTTP/container harnesses; server CPU/RSS/threads/SQLite disk metrics are `N/A (in-process mock)` (`null` in JSON), never `0`.
- `clientPeakRssBytes` and `clientRetainedRssBytes` are cumulative process `VmHWM` / `VmRSS` across the single harness run (`clientThreads = 11` throughout).
- `baseline` had no `x-dsh-metrics` instrumentation, so `sqlStmts`/`rowsRead`/`rowsWritten`/`doJsonParses` are `null` on baseline and measured on `optimized`.

### 4.1 Speed, CPU, RPCs & Status (All 35 Rows)

| Row ID | Status (`base → opt`) | `wallMs` (`base → opt`, ratio) | `p50Ms` / `p95Ms` (`base → opt`) | `clientCpuMs` (`base → opt`) | `serverCpuMs` (`base → opt`) | `rpcs` (`base → opt`, ratio) |
| --- | --- | --- | --- | --- | --- | --- |
| `B1-lifecycle-10-rtt0` | PASS → PASS | `1116.666 → 294.353` (`0.264×`) | `11.906/15.760 → 6.303/9.555` | `378.150 → 177.901` | `1250 → 300` | `90 → 40` (`0.444×`) |
| `B1-lifecycle-100-rtt0` | PASS → PASS | `9139.437 → 2477.590` (`0.271×`) | `10.307/13.690 → 5.936/7.363` | `2535.637 → 715.400` | `9820 → 2590` | `900 → 400` (`0.444×`) |
| `B1-lifecycle-10-rtt10` | PASS → PASS | `1607.671 → 674.831` (`0.420×`) | `16.854/21.655 → 16.303/18.483` | `188.839 → 67.747` | `810 → 300` | `90 → 40` (`0.444×`) |
| `B1-lifecycle-100-rtt10` | PASS → PASS | `14916.234 → 6327.363` (`0.424×`) | `16.294/18.531 → 15.377/17.385` | `1746.314 → 752.166` | `6630 → 2480` | `900 → 400` (`0.444×`) |
| `B2a-batch-append-200-rtt0` | PASS → PASS | `71.048 → 62.243` (`0.876×`) | `5.839/18.183 → 13.361/14.587` | `17.763 → 22.314` | `80 → 70` | `7 → 4` (`0.571×`) |
| `B2a-batch-append-2000-rtt0` | PASS → PASS | `248.855 → 130.357` (`0.524×`) | `5.148/171.930 → 15.038/52.157` | `91.301 → 122.497` | `210 → 120` | `7 → 4` (`0.571×`) |
| `B2a-batch-append-200-rtt10` | PASS → PASS | `151.349 → 101.580` (`0.671×`) | `15.915/36.990 → 23.499/29.911` | `35.580 → 31.677` | `80 → 50` | `7 → 4` (`0.571×`) |
| `B2a-batch-append-2000-rtt10` | PASS → PASS | `400.118 → 158.628` (`0.396×`) | `18.674/251.998 → 25.395/61.841` | `86.282 → 40.814` | `300 → 100` | `7 → 4` (`0.571×`) |
| `B2b-append-bound-plus-1-2001` | **FAIL** → PASS | `78.213 → 124.273` (`1.589×`) | `0/0 → 13.782/51.256` | `53.716 → 54.024` | `50 → 110` | `0 → 4` |
| `B2c-burst-append-10-rtt10` | PASS → PASS | `264.811 → 73.547` (`0.278×`) | `16.322/21.495 → 19.253/25.355` | `41.438 → 26.784` | `130 → 30` | `15 → 3` (`0.200×`) |
| `B2c-burst-append-100-rtt10` | PASS → PASS | `1920.996 → 77.929` (`0.041×`) | `17.123/23.019 → 21.269/25.338` | `381.153 → 38.924` | `840 → 30` | `105 → 3` (`0.029×`) |
| `B3a-read-200-rtt0` | PASS → PASS | `32.247 → 27.645` (`0.857×`) | `9.933/9.933 → 7.220/7.220` | `19.780 → 17.035` | `20 → 20` | `2 → 2` (`1.000×`) |
| `B3a-read-2000-rtt0` | PASS → PASS | `129.182 → 44.076` (`0.341×`) | `18.526/44.583 → 16.153/16.153` | `57.792 → 31.345` | `50 → 40` | `3 → 2` (`0.667×`) |
| `B3a-read-10000-rtt0` | PASS → PASS | `179.214 → 121.905` (`0.680×`) | `20.786/22.644 → 58.043/58.043` | `160.643 → 144.544` | `110 → 80` | `7 → 2` (`0.286×`) |
| `B3a-read-200-rtt10` | PASS → PASS | `49.995 → 45.036` (`0.901×`) | `21.395/21.395 → 17.541/17.541` | `17.522 → 15.644` | `10 → 20` | `2 → 2` (`1.000×`) |
| `B3a-read-2000-rtt10` | PASS → PASS | `88.406 → 63.382` (`0.717×`) | `16.772/32.498 → 25.904/25.904` | `45.538 → 26.828` | `20 → 0` | `3 → 2` (`0.667×`) |
| `B3a-read-10000-rtt10` | PASS → PASS | `243.309 → 140.910` (`0.579×`) | `30.787/32.791 → 63.381/63.381` | `133.042 → 124.845` | `130 → 90` | `7 → 2` (`0.286×`) |
| `B3b-read-large-500x20k` | PASS → PASS | `301.622 → 215.524` (`0.715×`) | `193.787/193.787 → 50.090/55.647` | `217.270 → 218.100` | `130 → 110` | `2 → 4` (`2.000×`) |
| `B3c-list-20` | PASS → PASS | `17.046 → 16.854` (`0.989×`) | `5.465/5.465 → 5.705/5.705` | `16.792 → 13.660` | `10 → 0` | `1 → 1` (`1.000×`) |
| `B3c-list-200` | PASS → PASS | `21.140 → 19.655` (`0.930×`) | `9.083/9.083 → 8.295/8.295` | `18.375 → 14.430` | `10 → 10` | `1 → 1` (`1.000×`) |
| `B4-snapshot-edit-100` | PASS → PASS | `102.844 → 126.756` (`1.233×`) | N/A | `21.216 → 4.818` | N/A (mock) | `1 → 3` (`3.000×`) |
| `B4-restore-100` | PASS → PASS | `62.909 → 152.703` (`2.427×`) | N/A | `14.990 → 9.704` | N/A (mock) | `1 → 4` (`4.000×`) |
| `B4-snapshot-edit-1000` | PASS → PASS | `574.369 → 207.503` (`0.361×`) | N/A | `61.900 → 4.067` | N/A (mock) | `1 → 3` (`3.000×`) |
| `B4-restore-1000` | PASS → PASS | `238.478 → 512.344` (`2.148×`) | N/A | `95.628 → 85.540` | N/A (mock) | `1 → 6` (`6.000×`) |
| `B4-snapshot-28m-cap` | **FAIL** → PASS | `1787.588 → 229.135` (`0.128×`) | N/A | `6.971 → 117.945` | N/A (mock) | `1 → 9` |
| `B5a-proxy-warm-10` | PASS → PASS | `2.194 → 1.720` (`0.784×`) | N/A | `2.210 → 1.735` | N/A (mock) | `20 → 10` (`0.500×`) |
| `B5a-proxy-warm-100` | PASS → PASS | `9.473 → 7.160` (`0.756×`) | N/A | `13.149 → 7.173` | N/A (mock) | `200 → 100` (`0.500×`) |
| `B5b-proxy-cold-burst-1` | PASS → PASS | `21.398 → 21.128` (`0.987×`) | N/A | `10.926 → 1.091` | N/A (mock) | `3 → 3` (`1.000×`) |
| `B5b-proxy-cold-burst-16` | PASS → PASS | `22.462 → 22.047` (`0.982×`) | N/A | `2.412 → 1.998` | N/A (mock) | `33 → 18` (`0.545×`) |
| `B5c-access-jwt-10` | PASS → PASS | `6.584 → 5.293` (`0.804×`) | N/A | `7.242 → 5.274` | N/A (mock) | `1 → 1` (`1.000×`) |
| `B5c-access-jwt-100` | PASS → PASS | `27.169 → 13.560` (`0.499×`) | N/A | `27.404 → 17.115` | N/A (mock) | `0 → 0` |
| `B6a-storage-loadall-100` | NOT_RUN → PASS | `0 → 14.337` | `null → 6.260/6.260` | `0 → 16.662` | `null → 20` | `0 → 2` |
| `B6a-storage-loadall-1000` | NOT_RUN → PASS | `0 → 31.738` | `null → 12.845/12.845` | `0 → 26.428` | `null → 30` | `0 → 2` |
| `B6b-attachment-dedup-10x256k` | NOT_RUN → PASS | `0 → 99.854` | `null → 5.269/23.220` | `0 → 32.155` | `null → 90` | `0 → 11` |
| `B6c-spill-range-4k-from-2m` | NOT_RUN → PASS | `0 → 9.306` | `null → 8.900/8.900` | `0 → 16.130` | `null → 0` | `0 → 1` |

*Note on `B3a-read-10000` `p50`/`p95`:* Per-request `p50`/`p95` increased (`20.786 → 58.043 ms` rtt0) solely because `7` smaller RPCs collapsed into `2` RPCs (1 `stat`/open + 1 full `10,000`-event transfer), so the single large read RPC *is* the median/p95 while total wall time fell `179.214 → 121.905 ms` (`-32%`).

### 4.2 RAM (Peak & Retained RSS + Heap), Disk, Network, Threads & Cache

| Row ID | `clientPeak / Ret RSS` (`base → opt`, MiB) | `clientHeap` (`base → opt`, MiB) | `serverPeak / Ret RSS` (`base → opt`, MiB) | `storedLogical / Alloc` (`base → opt`, B) | `sent / recv` (`base → opt`, B) | `thr` (`c/s`, `opt`) |
| --- | --- | --- | --- | --- | --- | --- |
| `B1-lifecycle-10-rtt0` | `116.9/111.4 → 109.7/102.7` | `17.8 → 16.9` | `570.5/569.4 → 575.4/574.2` | `5,172,204/5,210,112 → 3,345,629/3,383,296` (`0.647×`) | `3231/4352 → 2061/6522` | `11/79` |
| `B1-lifecycle-100-rtt0` | `143.1/143.1 → 121.2/121.2` | `20.3 → 18.9` | `668.1/667.3 → 628.3/628.3` | `10,190,362/10,227,712 → 9,808,260/9,846,784` (`0.963×`) | `32482/44134 → 20782/65834` | `11/77` |
| `B1-lifecycle-10-rtt10` | `143.3/143.3 → 123.4/123.4` | `19.6 → 24.3` | `574.1/573.5 → 567.2/567.0` | `5,188,627/5,226,496 → 3,349,749/3,387,392` (`0.646×`) | `3231/4352 → 2061/6522` | `11/77` |
| `B1-lifecycle-100-rtt10` | `141.5/141.5 → 131.1/131.1` | `17.3 → 21.8` | `658.1/658.1 → 623.4/623.2` | `10,194,363/10,231,808 → 9,812,428/9,850,880` (`0.963×`) | `32482/44134 → 20782/65834` | `11/78` |
| `B2a-batch-append-200-rtt0` | `141.6/141.6 → 131.1/131.1` | `20.2 → 24.8` | `564.0/564.0 → 564.5/564.5` | `1,143,479/1,179,648 → 908,451/946,176` (`0.794×`) | `48747/249 → 48769/477` | `11/75` |
| `B2a-batch-append-2000-rtt0` | `143.6/143.6 → 134.7/134.7` | `18.0 → 18.6` | `581.0/581.0 → 565.6/565.2` | `2,746,166/2,785,280 → 1,600,614/1,638,400` (`0.583×`) | `488148/253 → 488170/481` | `11/79` |
| `B2a-batch-append-200-rtt10` | `143.7/143.7 → 135.4/135.4` | `20.9 → 21.5` | `554.6/554.6 → 567.7/567.7` | `1,143,480/1,179,648 → 908,451/946,176` (`0.794×`) | `48747/249 → 48769/477` | `11/79` |
| `B2a-batch-append-2000-rtt10` | `140.6/108.9 → 138.3/138.3` | `13.4 → 32.1` | `582.9/582.9 → 575.4/575.4` | `2,795,607/2,834,432 → 1,612,974/1,650,688` (`0.577×`) | `488148/253 → 488170/481` | `11/85` |
| `B2b-append-bound-plus-1-2001` | `140.6/108.8 → 137.9/137.9` | `13.5 → 27.7` | `558.6/558.6 → 571.0/571.0` | `756,071/794,624 → 1,505,847/1,540,096` (`1.992×`*) | `0/0 → 360466/630` | `11/75` |
| `B2c-burst-append-10-rtt10` | `140.6/109.4 → 136.6/99.1` | `13.6 → 11.6` | `560.5/560.2 → 560.8/560.8` | `1,593,050/1,634,304 → 776,537/815,104` (`0.487×`) | `3499/362 → 2720/473` | `11/79` |
| `B2c-burst-append-100-rtt10` | `140.6/114.0 → 136.6/101.2` | `13.7 → 12.0` | `577.4/576.9 → 561.1/561.1` | `6,701,490/6,737,920 → 813,619/851,968` (`0.121×`) | `33290/1626 → 24411/477` | `11/77` |
| `B3a-read-200-rtt0` | `140.6/116.0 → 136.6/101.7` | `17.5 → 12.9` | `556.1/556.1 → 566.6/566.6` | `1,234,233/1,273,856 → 962,127/999,424` (`0.780×`) | `0/52489 → 0/52658` | `11/82` |
| `B3a-read-2000-rtt0` | `140.6/122.7 → 136.6/107.9` | `15.9 → 15.6` | `583.5/583.5 → 572.9/572.9` | `2,973,013/3,014,656 → 1,757,358/1,794,048` (`0.591×`) | `0/528921 → 0/529063` | `11/81` |
| `B3a-read-10000-rtt0` | `140.6/129.9 → 137.9/137.9` | `22.4 → 15.3` | `623.0/623.0 → 604.0/602.9` | `12,895,417/12,935,168 → 5,832,572/5,873,664` (`0.452×`) | `0/2657034 → 0/2657069` | `11/80` |
| `B3a-read-200-rtt10` | `140.6/132.5 → 136.6/125.4` | `26.3 → 14.6` | `557.1/557.1 → 564.6/564.6` | `1,221,873/1,261,568 → 962,127/999,424` (`0.787×`) | `0/52489 → 0/52658` | `11/78` |
| `B3a-read-2000-rtt10` | `140.6/137.1 → 136.6/133.1` | `23.4 → 27.4` | `583.5/583.5 → 576.7/576.7` | `2,968,890/3,010,560 → 1,782,078/1,818,624` (`0.600×`) | `0/528921 → 0/529063` | `11/79` |
| `B3a-read-10000-rtt10` | `153.8/153.8 → 158.2/158.2` | `20.4 → 15.6` | `626.8/625.8 → 603.9/603.2` | `12,915,884/12,955,648 → 5,832,572/5,873,664` (`0.452×`) | `0/2657034 → 0/2657069` | `11/80` |
| `B3b-read-large-500x20k` | `220.2/199.3 → 172.3/162.6` | `21.1 → 33.4` | `638.4/636.6 → 646.7/645.4` | `14,362,433/14,405,632 → 14,447,446/14,487,552` (`1.006×`) | `0/10067401 → 0/10067656` | `11/83` |
| `B3c-list-20` | `220.2/173.9 → 172.3/153.6` | `33.7 → 17.4` | `578.2/577.2 → 564.8/563.7` | `5,325,506/5,361,664 → 3,494,125/3,530,752` (`0.656×`) | `0/3905 → 0/5639` | `11/77` |
| `B3c-list-200` | `220.2/187.5 → 172.3/156.8` | `31.2 → 24.6` | `674.2/674.2 → 620.1/620.1` | `11,937,371/11,972,608 → 10,228,377/10,264,576` (`0.857×`) | `0/39106 → 0/56140` | `11/78` |
| `B4-snapshot-edit-100` | `220.2/186.8 → 172.3/161.2` | `12.2 → 16.7` | N/A | `storedBlob: 1,017,314 → 1,028,675` (`1.011×`) | `1017314/0 → 4675/4609` | `11/—` |
| `B4-restore-100` | `220.2/186.8 → 172.3/161.3` | `12.6 → 17.1` | N/A | N/A | `0/1017314 → 0/1028675` | `11/—` |
| `B4-snapshot-edit-1000` | `220.2/197.2 → 172.3/162.3` | `11.8 → 14.3` | N/A | `storedBlob: 10,263,661 → 10,287,907` (`1.002×`) | `10263661/0 → 47907/47820` | `11/—` |
| `B4-restore-1000` | `220.2/197.2 → 172.3/162.4` | `14.2 → 14.1` | N/A | N/A | `0/10263661 → 0/10287907` | `11/—` |
| `B4-snapshot-28m-cap` | `253.2/253.2 → 234.2/234.2` | `11.8 → 11.5` | N/A | N/A | `0/0 → 29360746/0` | `11/—` |
| `B5a-proxy-warm-10` | `253.5/253.5 → 234.4/234.4` | `12.6 → 12.2` | N/A | N/A | `0/20 → 0/20` | `11/—` |
| `B5a-proxy-warm-100` | `253.5/253.5 → 234.4/234.4` | `15.9 → 14.6` | N/A | N/A | `0/200 → 0/200` | `11/—` |
| `B5b-proxy-cold-burst-1` | `253.5/253.5 → 234.4/234.4` | `15.9 → 14.7` | N/A | N/A | `0/2 → 0/2` | `11/—` |
| `B5b-proxy-cold-burst-16` | `253.5/253.5 → 234.4/234.4` | `16.4 → 15.2` | N/A | N/A | `0/32 → 0/32` | `11/—` |
| `B5c-access-jwt-10` | `253.6/253.6 → 234.6/234.6` | `17.1 → 15.5` | N/A | N/A | `0/0 → 0/0` | `11/—` |
| `B5c-access-jwt-100` | `253.7/253.7 → 234.6/234.6` | `22.8 → 16.9` | N/A | N/A | `0/0 → 0/0` | `11/—` |
| `B6a-storage-loadall-100` | `null → 234.6/234.6` | `22.8 → 18.5` | `null → 581.6/580.8` | `null → 5,834,109/5,869,568` | `0/0 → 0/17456` | `11/80` |
| `B6a-storage-loadall-1000` | `null → 233.2/174.1` | `22.8 → 32.8` | `null → 686.7/686.7` | `null → 11,331,134/11,366,400` | `0/0 → 0/177656` | `11/78` |
| `B6b-attachment-dedup-10x256k` | `null → 233.2/174.2` | `22.9 → 36.3` | `null → 567.2/567.2` | `null → 1,093,355/1,138,688` | `0/0 → 262201/0` | `11/81` |
| `B6c-spill-range-4k-from-2m` | `null → 233.2/168.8` | `22.9 → 17.2` | `null → 580.6/580.6` | `null → 2,675,882/2,715,648` | `0/0 → 0/4096` | `11/77` |

*\*`B2b-append-bound-plus-1-2001` baseline failed immediately with `invalid-append` without storing any of the `2,001` events (`756 KB` empty DB), whereas optimized actually persisted all `2,001` events (`1.51 MB`).*

### 4.3 Internal Amplification Counters (`optimized` vs `baseline` where instrumented)

| Row ID | Cache State | `sqlStmts` | `rowsRead` | `rowsWritten` | `doJsonParses` | Row-Specific Counters (`base → opt`) |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `B1-lifecycle-10-rtt0` | cold fresh `workerd` + empty DO SQLite | `120` | `70` | `90` | `20` | — |
| `B1-lifecycle-100-rtt0` | cold fresh `workerd` + empty DO SQLite | `1200` | `700` | `900` | `200` | — |
| `B2a-batch-append-200-rtt0` | cold fresh `workerd` + empty DO SQLite | `30` | `13` | `210` | `3` | — |
| `B2a-batch-append-2000-rtt0` | cold fresh `workerd` + empty DO SQLite | `158` | `13` | `2010` | `3` | — |
| `B2b-append-bound-plus-1-2001` | cold fresh `workerd` + empty DO SQLite | `164` | `21` | `2013` | `3` | — |
| `B2c-burst-append-10-rtt10` | cold fresh `workerd` + empty DO SQLite | `14` | `11` | `19` | `2` | — |
| `B2c-burst-append-100-rtt10` | cold fresh `workerd` + empty DO SQLite | `21` | `11` | `109` | `2` | — |
| `B3a-read-200-rtt0` | seeded SQLite, fresh client handle | `2` | `201` | `0` | `0` | `readEvents: 200 → 200` |
| `B3a-read-2000-rtt0` | seeded SQLite, fresh client handle | `2` | `2001` | `0` | `0` | `readEvents: 2000 → 2000` |
| `B3a-read-10000-rtt0` | seeded SQLite, fresh client handle | `2` | `10001` | `0` | `0` | `readEvents: 10000 → 10000` |
| `B3b-read-large-500x20k` | seeded SQLite, fresh client handle | `4` | `505` | `0` | `0` | `readEvents: 500 → 500` |
| `B3c-list-20` / `B3c-list-200` | seeded SQLite, fresh client handle | `1` / `1` | `20` / `200` | `0` / `0` | `0` / `0` | `sessionCount: 20→20` / `200→200` |
| `B4-snapshot-edit-100` / `1000` | mock R2 pre-populated w/ init snapshot | — | — | — | — | `rejected413: 0→0` |
| `B4-snapshot-28m-cap` | empty mock R2, `25 MiB` single-PUT cap | — | — | — | — | `rejected413: 1 → 0` |
| `B5a-proxy-warm-10` | warm container + cached cookie | — | — | — | — | `portFetch: 20→10`, `probe: 9→0`, `inactivity: 10→0`, `exec: 0→0`, `destroy: 0→0` |
| `B5a-proxy-warm-100` | warm container + cached cookie | — | — | — | — | `portFetch: 200→100`, `probe: 99→0`, `inactivity: 100→0`, `exec: 0→0`, `destroy: 0→0` |
| `B5b-proxy-cold-burst-1` | cold container, `20 ms` exec | — | — | — | — | `portFetch: 3→3`, `exec: 1→1`, `destroy: 0→0` |
| `B5b-proxy-cold-burst-16` | cold container, `20 ms` exec | — | — | — | — | `portFetch: 33→18`, `exec: 16→1`, `destroy: 0→0` |
| `B5c-access-jwt-10` | `5 min` JWKS cache (cold) | — | — | — | — | `jwksFetches: 1→1`, `importKey: 10→1`, `okCount: 10→10` |
| `B5c-access-jwt-100` | `5 min` JWKS cache (warm) | — | — | — | — | `jwksFetches: 0→0`, `importKey: 100→0`, `okCount: 100→100` |
| `B6a-storage-loadall-100` / `1000` | seeded DO SQLite | `4` / `4` | `202` / `2002` | `0` / `0` | `0` / `0` | `loadedRecords: 100` / `1000` |
| `B6b-attachment-dedup-10x256k` | empty R2 bucket | — | — | — | — | `11` RPCs (`10` HEAD + `1` PUT = `262,201 B` sent) |
| `B6c-spill-range-4k-from-2m` | seeded R2 bucket (`2 MiB` object) | — | — | — | — | `rangeBytes: 4096` (`512×` less than full GET) |

Notice `rowsRead` on `B3a` equals `N + 1` (the exact `limit + 1` `hasMore` probe row), on `B3c` equals `N`, and on `B6a` equals `2N + 2` (SQLite composite index + table scan + `kv_units` read). `doJsonParses` is strictly `0` on every read and list path.

---

## 5. Two-Size (≥10×) Scaling Ladder

Scaling exponent `k = ln(cost(n2) / cost(n1)) / ln(n2 / n1)`: `k ≈ 0` constant, `k ≈ 1` linear, `k ≈ 2` quadratic (rejected).

| Pair | Primary Metric (`base k → opt k`) | Counter Metric (`base k → opt k`) | Assessment |
| --- | --- | --- | --- |
| `B1-lifecycle-10 → 100` (`rtt0`) | `wallMs: 0.913 → 0.925` | `rpcs: 1.000 → 1.000` | Linear (4 RPCs/session floor, `2.25×` lower constant) |
| `B1-lifecycle-10 → 100` (`rtt10`) | `wallMs: 0.967 → 0.972` | `rpcs: 1.000 → 1.000` | Linear (4 RPCs/session floor, `2.36×` faster) |
| `B2a-batch-append-200 → 2000` (`rtt0`) | `wallMs: 0.544 → 0.321` | `rpcs: 0.000 → 0.000` | Constant RPCs (`4`), sub-linear wall |
| `B2a-batch-append-200 → 2000` (`rtt10`) | `wallMs: 0.422 → 0.194` | `rpcs: 0.000 → 0.000` | Constant RPCs (`4`), sub-linear wall |
| `B2c-burst-append-10 → 100` (`rtt10`) | `wallMs: 0.861 → 0.025` | `rpcs: 0.845 → 0.000` | Collapsed from near-linear to **O(1)** (`3` RPCs) |
| `B3a-read-200 → 2000` (`rtt0`) | `wallMs: 0.603 → 0.203` | `rpcs: 0.176 → 0.000` | Constant RPCs (`2`) |
| `B3a-read-2000 → 10000` (`rtt0`) | `wallMs: 0.203 → 0.632` | `rpcs: 0.526 → 0.000` | Constant RPCs (`2`), sub-linear wall |
| `B3a-read-200 → 2000` (`rtt10`) | `wallMs: 0.248 → 0.148` | `rpcs: 0.176 → 0.000` | Constant RPCs (`2`) |
| `B3a-read-2000 → 10000` (`rtt10`) | `wallMs: 0.629 → 0.496` | `rpcs: 0.526 → 0.000` | Constant RPCs (`2`), sub-linear wall |
| `B3c-list-20 → 200` | `wallMs: 0.093 → 0.067` | `rpcs: 0.000 → 0.000` | Constant RPCs (`1`) |
| `B4-snapshot-edit-100 → 1000` | `wallMs: 0.747 → 0.214` | `bytesSent: 1.004 → 1.011`* | `O(manifest)` wire (`4.6 KB → 47.9 KB`, `214×` smaller constant) |
| `B4-restore-100 → 1000` | `wallMs: 0.579 → 0.526` | `bytesReceived: 1.004 → 1.000` | Sub-linear wall, exact `O(bytes)` download (`6` RPCs vs `1002` at `2923def`) |
| `B5a-proxy-warm-10 → 100` | `wallMs: 0.635 → 0.619` | `rpcs: 1.000 → 1.000` | Linear 1:1 HTTP forward (`2×` lower constant) |
| `B5b-proxy-cold-burst-1 → 16` | `wallMs: 0.018 → 0.015` | `rpcs: 0.865 → 0.646` | Flat wall; `execCalls` constant (`1`) |
| `B5c-access-jwt-10 → 100` | `wallMs: 0.616 → 0.409` | `importKey: 1.000 → n/a (0)` | RSA key import eliminated (`100 → 0`) |
| `B6a-storage-loadall-100 → 1000` | `wallMs: n/a → 0.345` | `rpcs: n/a → 0.000` | Constant RPCs (`2`), sub-linear wall |

*\*`B4-snapshot-edit` `bytesSent` scales linearly with manifest entry count (`100 → 1,000` filenames = `4.6 KB → 47.9 KB` raw JSON; note `1,000` pseudo-random paths gzip slightly less than structured paths), with `0` unchanged file bytes uploaded.*

---

## 6. Byte-Identical Correctness & Differential Oracle Proofs

### 6.1 Benchmark `outputDigest` Control Match (`29/29` Exact SHA-256 Matches, `0` Mismatches)

| Row ID | `baseline` SHA-256 (prefix) | `optimized` SHA-256 (prefix) | Verdict |
| --- | --- | --- | --- |
| `B1-lifecycle-10-rtt0` | `c336226a97ba` | `c336226a97ba` | MATCH |
| `B1-lifecycle-100-rtt0` | `b0ddd1ec5dcf` | `b0ddd1ec5dcf` | MATCH |
| `B1-lifecycle-10-rtt10` | `c336226a97ba` | `c336226a97ba` | MATCH |
| `B1-lifecycle-100-rtt10` | `b0ddd1ec5dcf` | `b0ddd1ec5dcf` | MATCH |
| `B2a-batch-append-200-rtt0` | `69af2cc1febc` | `69af2cc1febc` | MATCH |
| `B2a-batch-append-2000-rtt0` | `5ad326d712ef` | `5ad326d712ef` | MATCH |
| `B2a-batch-append-200-rtt10` | `69af2cc1febc` | `69af2cc1febc` | MATCH |
| `B2a-batch-append-2000-rtt10` | `5ad326d712ef` | `5ad326d712ef` | MATCH |
| `B2b-append-bound-plus-1-2001` | `FAIL (null)` | `PASS (8c8a5941)` | FIXED |
| `B2c-burst-append-10-rtt10` | `ab4293a2d665` | `ab4293a2d665` | MATCH |
| `B2c-burst-append-100-rtt10` | `36943a5ddef6` | `36943a5ddef6` | MATCH |
| `B3a-read-200-rtt0` | `69af2cc1febc` | `69af2cc1febc` | MATCH |
| `B3a-read-2000-rtt0` | `5ad326d712ef` | `5ad326d712ef` | MATCH |
| `B3a-read-10000-rtt0` | `fc2f43fc90b2` | `fc2f43fc90b2` | MATCH |
| `B3a-read-200-rtt10` | `69af2cc1febc` | `69af2cc1febc` | MATCH |
| `B3a-read-2000-rtt10` | `5ad326d712ef` | `5ad326d712ef` | MATCH |
| `B3a-read-10000-rtt10` | `fc2f43fc90b2` | `fc2f43fc90b2` | MATCH |
| `B3b-read-large-500x20k` | `862b72b98918` | `862b72b98918` | MATCH |
| `B3c-list-20` | `d54ccee7e8db` | `d54ccee7e8db` | MATCH |
| `B3c-list-200` | `b7ac1223f48f` | `b7ac1223f48f` | MATCH |
| `B4-snapshot-edit-100` | `4e274de9cdba` | `4e274de9cdba` | MATCH |
| `B4-restore-100` | `4e274de9cdba` | `4e274de9cdba` | MATCH |
| `B4-snapshot-edit-1000` | `2cdd1599a7b6` | `2cdd1599a7b6` | MATCH |
| `B4-restore-1000` | `2cdd1599a7b6` | `2cdd1599a7b6` | MATCH |
| `B4-snapshot-28m-cap` | `FAIL (null)` | `PASS (1696c767)` | FIXED |
| `B5a-proxy-warm-10` | `5b8e75261ed3` | `5b8e75261ed3` | MATCH |
| `B5a-proxy-warm-100` | `397b25b243d5` | `397b25b243d5` | MATCH |
| `B5b-proxy-cold-burst-1` | `f4867b4664f8` | `f4867b4664f8` | MATCH |
| `B5b-proxy-cold-burst-16` | `4e51de0a36ab` | `4e51de0a36ab` | MATCH |
| `B5c-access-jwt-10` | `4ac9069cdb3b` | `4ac9069cdb3b` | MATCH |
| `B5c-access-jwt-100` | `d69e2648008a` | `d69e2648008a` | MATCH |
| `B6a-storage-loadall-100` | `NOT_RUN (null)` | `PASS (2edc0fa0)` | NEW |
| `B6a-storage-loadall-1000` | `NOT_RUN (null)` | `PASS (fc460127)` | NEW |
| `B6b-attachment-dedup-10x256k` | `NOT_RUN (null)` | `PASS (8075ab2d)` | NEW |
| `B6c-spill-range-4k-from-2m` | `NOT_RUN (null)` | `PASS (929b11f4)` | NEW |

### 6.2 Automated Test & Smoke Verification (`10/10` + `3/3` Smoke Scripts)

| Suite / Script | Key Assertions |
| --- | --- |
| `tests/security.test.ts` | Access JWT rejects `alg:none`, `HS256`, 4-part, expired, future `nbf`, email mismatch; `kid` miss rotates with 15 s cooldown; v2 HMAC tokens enforce base64url, expiry, `containerId`, scopes, dual-secret rotation; Worker enforces tenant origin isolation, RFC1123 handles, auth header strip, traversal rejection, `411`, lying `Content-Length`, XSS headers |
| `tests/session-oracle.test.ts` | **100 seeds × 60 ops** differential oracle against reference model (virtual clock, drop-after-commit, renew races, forks, deletion w/ `blob_refs`, R2 spill, restart); `2,001`-event chunking; `50 → 1` burst coalescing; transient `503` renew tolerance; `x-dsh-rows-read >= 2052`; streaming JSONL export |
| `tests/session-persistence.test.ts` | Deletion capability and reservation lifecycle |
| `tests/workspace-do-oracle.test.ts` | W1 zero auth leak, W2 single-flight start/`exec`, W3 zero `destroy()` on app 401, warm 1-hop pin, hibernation hydration |
| `tests/providers.test.ts` | `storage-do` `KvUnit` contract + `delete-batch`, `credentials-kv` DO SQLite CAS, `attachment-r2` magic bytes/dedup/corrupt/streaming, `spill-r2` multipart + cache |
| `tests/workspace-sync.test.ts` | v3 packfiles, 40 B edit `< 1%` bytes, `28 MiB` chunked file, cold restore `<= 12` GETs, 20-edit bounded compaction (`pk.length <= 16`), v2 compatibility, mid-upload crash safety, traversal & pack-slice OOB rejection |
| `tests/entrypoint.test.ts` | `dsh-token-watch.mjs` split writes, `[?&]token=`, atomic `0600` file, token redaction |
| `worker pnpm smoke` | Live Miniflare `workerd` Worker + `SessionDO` basic lifecycle (`smoke OK`) |
| `worker pnpm smoke:full-s2` | End-to-end Miniflare S2 routes: R2 `HEAD`/`Range`/`411`/`412`/multipart, forks, deletion, storage KV, CAS credentials (`smoke-full-s2 OK`) |
| `worker pnpm smoke:recovery` | Write crash without lease release + 31 s lease expiry + Miniflare restart + full event readback |

---

## 7. Assumptions, Bounds, and `Bound + 1` Behavior Table

| Component | Bound / Threshold | Type | Behavior at `Bound + 1` | Refusal / Drop / Truncation? |
| --- | --- | --- | --- | --- |
| `SessionDO` write `MAX_EVENTS` / `MAX_BATCH_BYTES` | `2,000` events / `4 MiB` per HTTP request | Bounded window (client) + HTTP guard (server) | Provider chunks automatically (`B2b-2001`: **PASS**, `4` RPCs); raw HTTP client receives `400`/`413` | No client drop or cap |
| `SessionDO` single event `R2_SPILL_THRESHOLD_BYTES` | `256 KiB` | Spill threshold | Spills event body to R2 (`ev/<scope>/<sha256>`) with `blob_refs` refcount before SQLite commit | None (if no `BLOBS` binding, `> 1 MiB` returns `413`) |
| `SessionDO` batched `INSERT` | `14` rows/stmt (`98 <= 100` bound vars) | SQLite limit window | Loops cleanly across additional multi-row statements | None |
| `SessionDO` `delete-batch` | `90` keys/stmt (`92 <= 100` bound vars) | SQLite limit window | Loops cleanly across chunks inside one `transactionSync()` | None |
| `SessionDO` `GET /events` | `10,000` events / `4 MiB` default (`8 MiB` max) | Bounded read window | Sets `"hasMore": true` and client continues from `nextSeq` | No silent truncation |
| `SessionDO` `append_receipts` | `64` latest receipts/session | Bounded ring | Evicts oldest receipt in same transaction; safe for recent retries | Old retries past 64 return `409 seq-conflict` |
| `SessionDO` `LEASE_MS` | `30,000 ms` (renew every `8,000 ms`) | TTL | Expired writer rejected with `409 stale-lease`; monotonic clock floor blocks skew | Safe fencing |
| Worker R2 streaming upload | `Content-Length` required; exact `FixedLengthStream` byte count | Protocol bound | Missing length → `411`; lying length → stream abort; `If-None-Match: *` collision → `412` | Intentional fail-closed security |
| `attachment-r2` / `spill-r2` | `20 MiB` image limit; `> 8 MiB` spill multipart | Window / spec | `saveFileStream`/`readFileStream` stream without buffering whole file; spills `> 8 MiB` use R2 multipart | Image limit returns `AttachmentError` |
| `WorkspaceDO` `MAX_RETRY_BODY_BYTES` | `256 KiB` | Resident retry window | Larger/streaming bodies forward directly with zero buffering; on 401 they return 401 & refresh cookie async | Zero OOM clone; no retry of >256 KiB body |
| `WorkspaceDO` `DESTRUCTIVE_RECOVERY_COOLDOWN_MS` | `15,000 ms` | Safety guard | App 401 never destroys; dead-token destroy blocked during cooldown & single-flight fenced | Prevents destroy storm |
| `dsh-sync.mjs` packfile / compaction | `<= 1 MiB` file packed; `<= 4 MiB` pack/chunk; `MAX_LIVE_PACKS = 16` | Bounded window | Files `> 1 MiB` chunk at `4 MiB` (`B4-28m`: **PASS**, `9` RPCs); `>= 16` packs compacts sparse/tiny packs (`< 1 MiB` or `< 50%`) | None |
| `dsh-token-watch.mjs` log ring | `2 × 4 MiB` files | Rotating disk bound | Rotates oldest log file at `4 MiB` | Bounds disk to `8 MiB` |

---

## 8. Mandatory Macro Give-Up Table

| Macro Decision | What We Gave Up | Why | Bound / Mitigation |
| --- | --- | --- | --- |
| Single-RTT `SessionDO` + DO SQLite CAS credentials | Workers KV global edge read caching for credentials | `CredentialProvider.modifyRecord` requires linearizable CAS; KV is eventually consistent | Single user's DO co-locates credentials with sessions (`~1` round trip) |
| `dsh-sync.mjs` v3 `4 MiB` CAS packfiles | Single-request `tar -czf` simplicity & lowest loopback wall time on cold restore | Eliminates `25 MiB` `413` cliff and `214×` redundant upload bytes on incremental edits | `B4-restore-1000` uses `6` RPCs (vs `1,002` at `2923def`) and lower CPU than `tar` |
| CAS retention in R2 (no immediate delete on snapshot) | Reclaiming R2 bytes of superseded packs immediately | Deleting packs during concurrent or crashed snapshots risks dangling manifests | Bounded live packs (`<= 16` sparse compaction); explicit offline GC / R2 lifecycle rule |
| Zero-parse raw JSON storage in SQLite | SQLite-side JSON indexing on arbitrary event fields | Avoids double `JSON.parse` CPU/RAM cost on every append & read | Denormalized `title`/`title_seq`/`cwd`/`parent_session` columns + bounded `/search` |
| `R2` spill at `> 256 KiB` | Single-table locality for huge events | Keeps DO SQLite & isolate heap bounded under `128 MiB` | R2-PUT-first crash safety + `blob_refs` refcount preserving forked children |
| `B3b` `4 MiB` read paging window | Fetching an entire `10 MiB` history in `1` data RPC | Protects `128 MiB` isolate heap and cuts `p50`/`p95` `3.9×` | `B3b` wall time still improved `301.6 → 215.5 ms` (`2 → 4` RPCs) |
| Exact `4`-RPC sequential session lifecycle | Collapsing `create + open + close` across DSH API calls | DSH `SessionPersistence` interface exposes separate `create()`, `open()`, and `close()` calls | Requires DSH upstream API change to go below `4` RPCs |

---

## 9. Mandatory Memory Budget Table

| Location | Data Structure | Bound / Instance | Worst-Case Total | Past-Bound Behavior |
| --- | --- | --- | --- | --- |
| Worker (`access.ts`) | `Map<kid, CryptoKey>` JWKS cache | `~20` keys (~`10 KiB`) | `< 64 KiB` / isolate | Refreshed on TTL or unknown `kid` (`15 s` cooldown) |
| Worker (`access.ts`) | Cached HMAC v2 `CryptoKey`s | `<= 2` keys (active + previous) | `< 1 KiB` / isolate | Constant |
| Worker (`index.ts`) | `FixedLengthStream` R2 PUT limiter | `O(1)` streaming backpressure | `<= 1` chunk in flight | Aborts on overflow / `412` early cancel |
| `SessionDO` | `POST /events` body read (`readStreamBounded`) | `4 MiB` | `4 MiB` | Returns `413` before buffering past bound |
| `SessionDO` | `GET /events` page buffer | `4 MiB` default (`8 MiB` max) | `8 MiB` | Stops loop, emits `hasMore: true` |
| `SessionDO` | `GET /export.jsonl` stream | `256` rows/pull | `~1–4 MiB` | Pull-based backpressure |
| `SessionDO` | R2 concurrent hydration pool | `4` of `6` outbound slots | `4` spilled events | Queued in `mapWithConcurrency` |
| `WorkspaceDO` | `cookies` map + `exchanging` map | `1–few` authorities | `< 16 KiB` / DO | Cleared on container exit/destroy |
| `WorkspaceDO` | `bufferRetryableBody()` | `256 KiB` | `256 KiB` / in-flight POST | Streams unbuffered if larger/unknown length |
| `session-persistence-do` | Coalescing `pendingAppends` frame | `2,000` events / `4 MiB` | `4 MiB` / active handle | Splits into sequential frames (`0 ms` delay) |
| `dsh-sync.mjs` | Shared file buffer + pack build buffer | `4 MiB` read + `<= 4 MiB` pack | `~16 MiB` (`4` concurrent) | Flushes pack at `4 MiB`, streams chunks |
| `dsh-token-watch.mjs` | Split-write line buffer + log ring | `1` line cap + `2 × 4 MiB` on disk | `< 1 MiB` RAM, `8 MiB` disk | Rotates oldest log file |

---

## 10. Security & Concurrency Audit Closure Table

The initial multi-agent audit cataloged **16 P0, 14 P1, and 9 P2** findings across auth, Worker routing, `SessionDO`, `WorkspaceDO`, providers, and container scripts. All in-scope code findings are closed in `opt/architecture-v2`:

| Severity | Finding Category | Implementing Commit(s) | Verifying Test(s) |
| --- | --- | --- | --- |
| **P0** | Access JWT algorithm/format/claim confusion (`alg:none`, `HS256`, 4-part, `nbf`/`exp`/`iss`/`aud`/`email`), partial-config fail-open, dev-mode header bypass (`cf-ray`/host check) | `0054467`, `a1b18a8` | `tests/security.test.ts` |
| **P0** | Service token forgery/no expiry/no container binding/no rotation | `0054467`, `92312a6` | `tests/security.test.ts` |
| **P0** | Tenant origin isolation (handle checked after `/v1/*`) & auth/Access/identity header leak to container | `a1b18a8`, `92312a6` | `tests/security.test.ts`, `tests/workspace-do-oracle.test.ts` (W1) |
| **P0** | R2 path traversal, malformed `%`, lying/missing `Content-Length`, missing `nosniff`/`attachment`/CSP headers, R2 `412` stream deadlock | `a1b18a8`, `2923def` | `tests/security.test.ts`, `smoke-full-s2.sh` |
| **P0** | `WorkspaceDO` destructive `container.destroy()` on app-level `401`, concurrent `exec()` storm, `request.clone()` OOM | `92312a6` | `tests/workspace-do-oracle.test.ts` (W2, W3) |
| **P0** | `dsh-sync.mjs` / legacy tar path traversal, escaping symlinks, unverified restore chunks, partial-upload snapshot corruption | `50d7d52`, `5eb36b8` | `tests/workspace-sync.test.ts` |
| **P0** | `SessionDO` non-monotonic clock/lease resurrection, `seq-conflict` vs `400` ordering, `storage.sync()` TOCTOU, missing `blob_refs` GC breaking forks, missing `delete` capability | `b5da197`, `ccb2f80`, `d005b31` | `tests/session-oracle.test.ts`, `smoke:recovery`, `smoke-full-s2.sh` |
| **P1** | `SessionDO` silent truncation past `2,000` events / byte caps, un-idempotent network retry, `DELETE /lease` ignoring owner/epoch, `POST /lease/renew` mutating expired leases | `b5da197`, `d005b31`, `7846442` | `tests/session-oracle.test.ts` (100 seeds × 60 ops) |
| **P1** | Unimplemented `storage-do`, `credentials-kv` (non-CAS KV race), `attachment-r2` (missing magic-byte/dimension/corrupt checks), `spill-r2` (missing multipart/cache) | `ccb2f80`, `de5bbd5`, `adaa347` | `tests/providers.test.ts`, `smoke-full-s2.sh` |
| **P1** | `WorkspaceDO` hibernation losing `userId`/`handle`/`inactivityTimeout`/`monitor()`; `dsh-token-watch` torn writes & unredacted token logs | `92312a6`, `50d7d52` | `tests/workspace-do-oracle.test.ts`, `tests/entrypoint.test.ts` |
| **P1** | Production KV ID leaked in test wrangler configs; hardcoded external `DSH_S2_ENDPOINT` in `Dockerfile` | `92312a6`, `50d7d52` | Static config inspection |
| **P2** | `s2-core` `Headers` spread / bodyless `content-type` / `AbortSignal` / typed `S2Error.errorCode`; `405` on unsupported methods; `session-do` lazy `rowsRead`/`rowsWritten` instrumentation; `dsh-sync.mjs` unbounded pack growth | `de5bbd5`, `a1b18a8`, `5eb36b8`, `7846442` | `tests/providers.test.ts`, `tests/workspace-sync.test.ts`, `tests/session-oracle.test.ts` |

---

## 11. Honest `NOT_RUN` & Unverified Production Scope

| Item | Status | Exact Reason |
| --- | --- | --- |
| `docker build -f worker/containers/dsh/Dockerfile` & `NODE_COMPILE_CACHE` cold startup gain | `NOT_RUN` | Docker daemon unavailable on host (`Cannot connect to the Docker daemon`) |
| `tests/dsh-http-e2e.mjs` (full DSH Web container restart E2E) | `NOT_RUN` | Requires Docker daemon |
| `worker pnpm smoke:egress` (real Cloudflare Container outbound egress + `dsh.internal`) | `NOT_RUN` | Requires Docker daemon |
| Live Cloudflare edge deployment (`wrangler deploy`), real Cloudflare Access JWKS rotation, real R2 billing/latency, live Cloudflare Containers hibernation & outbound HTTPS CA injection | `NOT_RUN` | No production Cloudflare account/domain/credentials in this environment |

All container-side Node/shell scripts (`dsh-sync.mjs`, `dsh-token-watch.mjs`, `dsh-spill-get`, `entrypoint.sh`, `dsh-snapshot.sh`, `dsh-restore.sh`) and Worker/DO/provider paths were verified directly on Linux with Node `v22.24.0`, `node:sqlite`, and local Miniflare `workerd 1.20261113.1`.
