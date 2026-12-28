# DSH on Cloudflare

This repository explores how to run [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) on Cloudflare Workers, Durable Objects, and Containers. The research separates the control, execution, and static-asset planes.

> **Status:** The runtime supports single-user session persistence. Local Miniflare and DSH container recovery tests pass. Deployment and the complete Cloudflare access path remain unverified. Other persistence providers are under development. The runtime and DSH types use `0.4.0-rc.1`.

The original research used DSH `0.2.2-alpha.2` at commit `5bda6f45`. The Cloudflare research references official documentation from November 2026. It labels each claim as directly verified, self-reported, inferred, or unverified.

## Current architecture

![Current DSH on Cloudflare runtime architecture](docs/current-runtime-architecture.svg)

The container can access the public internet. Requests to `dsh.internal` use the internal Worker route for session and workspace storage. The public Worker requires an Access identity.

Green nodes mark session capabilities tested locally. Amber nodes identify Cloudflare paths or storage work that still need validation. Blue marks public egress tested locally. These tests do not establish production readiness.

## Original research diagram

The following diagram shows the original target architecture, not the current runtime.

![Original research architecture](docs/dsh-cloudflare.arch.png)

The diagram has an [editable source](diagrams/dsh-cloudflare.excalidraw) and an [online version](https://app.excalidraw.com/s/9Zq6XgRe98z/48CDWwW7yTR).

## Research overview

These findings and the target architecture describe the older DSH version used in the research. They do not describe the current implementation. See the [runtime README](runtime/README.md) for current features and tests.

1. **The DSH loop cannot run directly in a Durable Object.** The researched host uses Node 24.9 or later. It loads Cordis plugins dynamically, listens with `node:http`, and uses the `/api/remote.mux` WebSocket. It also uses JSONL logs, `flock(2)`, native PTY and Landlock components, and pnpm. At the time of the research, Workers provided an in-memory `node:fs` and nonfunctional stubs for `node:child_process`, `node:sqlite`, and `node:worker_threads`.
2. **Providers separate the kernel from platform services.** The studied web profile contained 192 plugin rows. Of 131 host rows, 95 (72.5%) were platform-independent. The agent-loop dependency closure contained five packages and no platform bindings. Almost all 36 platform-bound rows were providers or host components.
3. **A `workerd` bundle was proposed.** The proposal treats Cloudflare as a third execution environment after local and SSH. Upstream removed the earlier E2B implementation. The reasons for that removal informed the acceptance criteria.
4. **Target architecture:** A Worker handles identity, `/api` envelopes, WebSocket multiplexing, and static assets. A Durable Object kernel handles the agent plane, SQLite session events, and KV. An execution arm uses a container for `fs`, `spawn`, and PTY. The remaining services are R2, AI Gateway, and the DeepSeek API.
5. **Proposed stages:** S1 hosts the full process, estimated at one week. S2 moves session logs outside the container, estimated at 1–1.5 person-months. S3 moves the kernel into a Durable Object, estimated at 15–22 person-weeks and subject to two decision gates.

## Repository contents

| Path | Contents |
|---|---|
| [runtime/](runtime/) | Session provider, Worker, Durable Objects, container image, and unfinished providers |
| [docs/dsh-cloudflare.md](docs/dsh-cloudflare.md) | Four deployment topologies, Cloudflare constraints, component mapping, three `$DSH_HOME` persistence options, costs, acceptance stages, and comparisons with other control planes |
| [docs/dsh-module-split.md](docs/dsh-module-split.md) | The 192 plugin rows, three planes, 36 platform-bound rows, three blockers, a profile outline, estimates, and decision gates |
| [docs/dsh-cloudflare.arch.png](docs/dsh-cloudflare.arch.png) | Diagram of the target architecture, module split, and stages |
| [diagrams/dsh-cloudflare.excalidraw](diagrams/dsh-cloudflare.excalidraw) | Editable diagram source |
| [NOTES.md](NOTES.md) | Decisions, open questions, and four proposed next deliverables |
| [docs/gate0-measurements.md](docs/gate0-measurements.md) | Measurements from 166 sessions. Tool execution occupied 54.9% of wall-clock time. Neither S3 criterion in section 7 was met. |
| [docs/execarm-protocol.md](docs/execarm-protocol.md) | Proposed transport, frames, methods, and acceptance criteria for the kernel and execution arm |
| [docs/do-sqlite-schema.md](docs/do-sqlite-schema.md) | Session event schema, revisions, leases, and migration design for S2 |
| [docs/cloudflare-facts-2026-11.md](docs/cloudflare-facts-2026-11.md) | Review of 73 claims against 19 official pages, with differences from the design documents |

## Continue the research

```sh
git clone git@github.com:tokenaissance/dsh-cloudflare.git
cd dsh-cloudflare
```

Read `NOTES.md` and the research documents in `docs/`. Continue with the open questions. References to `packages/...` and `vendor/...` line numbers use DSH commit `5bda6f45`. Check those references again for other versions.

## Research constraints

The research identified Cloudflare Containers as the place to run the full DSH host. The host needs a Node process, subprocesses, PTY, native addons, and writable storage. Workers and Durable Objects can handle the front door and session ledger. The research identified `stub.fetch(request)` and `getTcpPort(8080).fetch()` as forwarding mechanisms, including WebSocket upgrades.

Session logs need storage outside the container if the container is disposable. The original research noted that container storage is temporary. Filesystem snapshots were a beta feature with a 30-day limit. It also rejected R2-FUSE for `$DSH_HOME` because the session directory relies on `flock`, atomic renames, and revision publication. The estimated cost of a full split was 4,000–6,000 lines and 15–22 person-weeks, with runtime plugin installation no longer available.

The repository contains no production credentials. It includes Wrangler deployment commands and configuration, but deployment remains unverified. The research documents cite Cloudflare sources and DSH source paths. Open measurements include container startup time, memory, image size, and bwrap and Landlock availability. They also include the `sandbox-shim` dependency, WebSocket behavior and cost, and write performance after snapshot restoration. See section 11 of `docs/dsh-cloudflare.md`.

## Self-hosting and deployment

This repository targets self-hosting behind Cloudflare Access. It contains no third-party SaaS boilerplate. Only local tests are complete. Actual deployment and the Cloudflare Access path remain unverified. Review the configuration and limits in the [runtime README](runtime/README.md) before deployment.

Public deployments should display the "Powered by Tokenaissance LLC" badge in the site footer, as described in [TRADEMARK.md](TRADEMARK.md):

```html
<a href="https://tokenaissance.com" rel="noopener">
  <img src="https://tokenaissance.com/badge/powered-by.svg"
       alt="Powered by Tokenaissance LLC" height="24">
</a>
```

## License

- **Code:** [MIT](LICENSE). Copyright (c) 2026 Tokenaissance LLC.
- **Attribution and brand policy:** [NOTICE](NOTICE) and [TRADEMARK.md](TRADEMARK.md).
- The MIT License grants copyright permissions only. It does not grant trademark rights. The badge request in TRADEMARK.md is a brand policy, not a condition of the MIT License.
- This repository contains no third-party SaaS boilerplate code. DSH is a third-party dependency under the MIT License. See [NOTICE](NOTICE).

<!-- TODO(legal): replace with the verified legal name -->
