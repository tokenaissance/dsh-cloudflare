# dsh-cloudflare runtime

The runtime runs DSH Web in a container and stores session events in Durable Object SQLite. A Worker checks identity and forwards requests. This implementation does not modify DSH source code.

The first goal is for one user to open DSH, create a session, and recover it after a container restart. The container and DSH type dependencies use `0.4.0-rc.1`. Cordis uses `4.3.0` and Schemastery uses `3.21.0`.

## Current status

- The session provider supports create, read, append, list, and writer leases. It does not yet support session deletion or forks.
- SessionDO stores session events. Writes require a valid lease and contiguous event sequence numbers. An expired lease cannot write.
- Local Miniflare tests cover denied access, lease conflicts, event writes, and event recovery after an abnormal process exit.
- A separate local Docker test creates a session through the DSH Web API. After a container restart, the test finds the session in the DSH session list.
- The storage, credentials, attachment, and spill providers remain unfinished interfaces. The image enables only the session provider.
- Cloudflare Access, WorkspaceDO container forwarding, outbound interception, and a complete deployment remain unverified. Local tests do not establish production readiness.
- WorkspaceDO enables direct internet access for the container. The `dsh.internal` route still uses the internal Worker handler. External model calls require credentials and remain unverified.

## Components

| Path | Purpose |
|---|---|
| `worker/` | Worker, SessionDO, WorkspaceDO, container image, and local test configuration |
| `packages/session-persistence-do/` | DSH session provider that calls the Worker API |
| `packages/s2-core/` | Worker API client |
| `packages/storage-do/`, `credentials-kv/`, `attachment-r2/`, `spill-r2/` | Unfinished persistence providers |
| `packages/bundle-s2/` | Proposed configuration for the other providers. The current image does not use it. |
| [Local testing guide](local-testing.md) | Test scope and DSH Web API recovery test notes |

## Local checks

Install dependencies in a Node 24 environment. Run the type check and tests:

```sh
cd runtime
corepack pnpm install --frozen-lockfile --config.auto-install-peers=false
corepack pnpm typecheck
corepack pnpm test
cd worker
corepack pnpm smoke
corepack pnpm smoke:recovery
```

`smoke` tests the Worker and SessionDO with `wrangler.smoke.toml` and Miniflare. This configuration does not start a Cloudflare container. `smoke:recovery` writes DSH session events, exits the provider process without releasing its lease, and restarts Miniflare. The test waits 31 seconds for the 30-second lease to expire. It then reads the events.

The test scripts use temporary persistence directories and do not need a Cloudflare account. Test identity headers work only when `ALLOW_INSECURE_DEV=true`, no service secret is configured, and the request host is a loopback address. These headers do not replace Cloudflare Access.

To test the DSH container separately, build the image from `runtime/`:

```sh
docker build -f worker/containers/dsh/Dockerfile -t dsh-cloudflare-local .
```

The image loads the session provider through `session-patch.yml` in the DSH Web profile. `tests/dsh-http-e2e.mjs` creates a session through the DSH Web API and checks it after a container restart. The [local testing guide](local-testing.md) describes the test and its limits. The container test uses Miniflare, but does not cover the WorkspaceDO container forwarding path.

## Container internet access

WorkspaceDO starts the container with internet access enabled. DSH and its tools can connect to public services without a domain allowlist. The `dsh.internal` HTTP route remains intercepted by the Worker for session and workspace storage. The public Worker requires an Access identity and rejects service tokens. Cloudflare Containers applies its own network limits.

Container code can send data to external services. Treat workspace files and credentials available inside the container as accessible to that code. Use a trusted user and trusted tools.

Run `corepack pnpm smoke:egress` from `runtime/worker` to test the actual WorkspaceDO startup path with local Wrangler and Docker. The test uses its own temporary local Worker configuration. It checks HTTP, TCP, and HTTPS reachability to public services, plus the internal session API. It also checks that the public API rejects a valid service token. The external checks use unauthenticated requests and do not confirm a model response. Do not deploy `wrangler.egress-test.toml`.

## Workspace recovery and DSH token

When recovery is enabled, `dsh-restore.sh` reads the workspace snapshot. A missing snapshot is treated as a first start. Other recovery errors stop DSH from starting. `dsh-snapshot.sh` can upload a workspace snapshot on demand, with a 25 MiB limit. Automatic snapshots and file recovery after restart have not passed end-to-end validation.

The container writes the DSH launch token to a file with `0600` permissions. WorkspaceDO reads the token and exchanges it for a DSH cookie. It uses that cookie to forward requests. The full exchange and forwarding path still needs validation in Cloudflare.

The runtime includes a Wrangler deployment command, but deployment remains unverified. Before deployment, configure the owner, workspace name, Cloudflare Access, and service secret. Test the target environment.

## Design references and historical results

The design references are `docs/dsh-cloudflare.md`, `docs/do-sqlite-schema.md`, `docs/execarm-protocol.md`, and `docs/cloudflare-facts-2026-11.md`. An earlier image test used DSH `0.2.2-rc.1`. Its build took 352 seconds and produced a 1.33 GB image. These numbers do not describe the current image.

The earlier test found that DSH rejects the bind addresses `0.0.0.0` and `::`. The entrypoint therefore selects a concrete IP address. An earlier npm install skipped some install scripts. Check the native dependencies separately if PTY or subprocess features fail.
