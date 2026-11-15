# dsh-cloudflare-s2

DSH on Cloudflare 的 **S2 运行时包**：把持久面搬出容器（会话事件 → DO SQLite，附件/spill → R2，设置/凭据 → DO KV / Worker Secrets），容器里继续跑完整 `dsh --profile web`。

> 状态：v1。`s2/worker` 是裸 Worker + Access + DSH SPA（Worker + SessionDO + WorkspaceDO + 容器镜像），provider 包仍是接口骨架；已通过 rc.3 类型检查与 `/v1/sessions` 本地冒烟，未部署。
> 设计依据：`tokenaissance/dsh-cloudflare` 仓库的 `docs/dsh-cloudflare.md`、`docs/do-sqlite-schema.md`、`docs/execarm-protocol.md`、`docs/cloudflare-facts-2026-11.md`。

## 为什么不用改 DSH 源码

DSH 的持久面都是 capability seam（`ctx.sessionPersistence` / `ctx.storage` / `ctx.credentials` / `ctx.attachments` / `ctx.spillStore`），官方明确 out-of-tree provider 可用。本仓库只提供 provider 包 + 一个 profile bundle，DSH 核心 0 行改动。

## 包

| 包 | seam | 目标后端 |
|---|---|---|
| `@tokenaissance/dsh-session-persistence-do` | `ctx.sessionPersistence` | DO SQLite 事件表 |
| `@tokenaissance/dsh-storage-do` | `ctx.storage` | DO KV |
| `@tokenaissance/dsh-credentials-kv` | `ctx.credentials` | Worker Secrets / DO KV |
| `@tokenaissance/dsh-attachment-r2` | `ctx.attachments` | R2 |
| `@tokenaissance/dsh-spill-r2` | `ctx.spillStore` | R2 |
| `@tokenaissance/dsh-cloudflare-s2` | profile bundle | 禁用本地 provider + 插入上面这些 |
| `worker/` | Cloudflare Worker + DO | 事件 API / blob API / 鉴权 |

## 装配（容器镜像）

```sh
dsh plugin --profile web add @tokenaissance/dsh-cloudflare-s2
dsh --profile web --no-open --host 0.0.0.0 --port 8080
```

bundle 的 `cordis.patch.yml` 把 `session-persistence-jsonl` / `attachment-local` / `credentials` / `spill-local` / `storage-json` 禁用，再插入 DO/R2/KV provider。

## 待办核对（开始实现前）

1. `AttachmentStore` 的 `imageHostPath`/`fileHostPath` 在 R2 provider 下返回 `undefined`，确认 UI 走 HTTP 路由取图；
2. `spill` locator 用 R2 路径，确认 retrieval hint 文案不指向本地路径；
3. `settings`/`storage` 是否有绕过 seam 直接读文件的地方（目前 grep 未发现）；
4. `append` 的批量/flush 策略（每 turn 数十次 append，需要合并窗口）。

## 类型检查与本地冒烟

类型基线是 **DSH checkout `0.2.2-rc.3`**（本机 `/home/dell/src/deepseek-harness`）：
`s2/tsconfig.json` 用 `paths` 把 `@deepseek-ai/cordis`、`@deepseek-ai/schemastery`、
`@deepseek-ai/dsh-session`、`@deepseek-ai/dsh-session-persistence`、`@deepseek-ai/dsh-storage`、
`@deepseek-ai/dsh-credentials`、`@deepseek-ai/dsh-attachment`、`@deepseek-ai/dsh-spill` 指向该
checkout 已构建的 `lib/types`。仓库里**不安装** npm 上的 `@deepseek-ai/*`：npm 上仍是
`0.0.1-rc.1`，与 rc.3 的抽象契约不一致。容器镜像里的运行时仍是 `0.2.2-rc.1`
（`worker/containers/dsh/Dockerfile`）——即「**类型基线 rc.3、运行时 rc.1**」。

前提：checkout 位于 `s2/tsconfig.json` 的 `../../../deepseek-harness`（即仓库根目录的
`../../deepseek-harness`）；换位置时改 `tsconfig.json` 的 `paths`。

```sh
cd s2
pnpm install --config.auto-install-peers=false   # 不自动拉 npm 上的 @deepseek-ai/* peer
pnpm typecheck                                   # tsc -p tsconfig.json --noEmit
```

本地冒烟（Miniflare）：`wrangler dev` 会为 `[[containers]]` 调 Docker 构建镜像，本地没有
buildx 时起不来。`worker/wrangler.smoke.toml` 去掉该块、保留 SESSION/WORKSPACE/R2/KV 绑定与
`[exports.*]`，只跑 `/v1/sessions`：

```sh
cd s2/worker
pnpm smoke                       # = bash scripts/smoke-sessions.sh：wrangler dev + create/append/read/list/conflict/lease 七步断言
```

脚本用 `--persist-to $(mktemp -d)` 隔离 DO SQLite（默认 `.wrangler/state` 会跨次运行保留，
导致第二次 `expectedNextSeq=0` 直接 409）；未配置 `ACCESS_TEAM`/`ACCESS_AUD` 时，本地鉴权用
`cf-access-authenticated-user-email` + 同值的 `x-dev-user`。手工调用时同理带这两个头。

**注意**：这个 dev 兜底只在本地 Miniflare 有效——Cloudflare 边缘会剥离 `cf-*` 请求头，
所以部署后用 `wrangler secret put S2_SERVICE_SECRET` 并带 `Authorization: Bearer v1.<b64(user)>.<b64(hmac)>`。
2026-11-15 已在真实边缘（经 SG 出口）用服务令牌跑通同样的 7 步冒烟。

`worker/src/workspace-do.ts` 的 `[[containers]]` 路径（容器启动、TCP 端口转发）只能部署后在
Cloudflare 上验证，本地冒烟覆盖不到。

## 镜像构建与验证（2026-11-15）

`worker/containers/dsh` 构建成功：**352 s（5 分 52 s）**、镜像 **1.33 GB**（`node:24-bookworm-slim` + `dsh@0.2.2-rc.1`，654 个 npm 包）。

验证：
- `dsh --version` → `0.2.2-rc.1`
- `hostname -i` 在容器里返回具体 IP（entrypoint 用它做 `--host`）
- `dsh web --help` 含 `--host/--port/--no-open/--public-url/--trusted-host`
- `--host 0.0.0.0` 与 `--host ::` 都 **exit 1**（DSH 明确拒绝 wildcard，证实 entrypoint 必须取具体地址）
- 起容器后 `GET /` → 401，`GET /?token=…` → 303，无需额外初始化

注意：
- entrypoint 现在支持参数透传（`docker run image dsh --version` 直接执行；无参数时起 `dsh web`）。
- npm 安装时跳过了 5 个 install script（node-pty/koffi 等）；node-pty 的 `prebuilds/linux-x64/pty.node` 已随包发布，`dsh web` 可正常启动。若后续 PTY/子进程异常，用 `npm i -g --allow-scripts=<list>` 重建镜像。


## 工作区与 profile 恢复（v1）

`WorkspaceDO` 启动容器时传 `DSH_S2_RESTORE=1`、`DSH_S2_WORKSPACE=/workspace` 和 `DSH_S2_TOKEN`：

- `dsh-restore.sh`：冷启动先从 `GET /v1/blobs/workspace/snapshot.tar.gz` 解到 `/workspace`，再拉 `profile/cordis.patch.yml` 到 `$DSH_HOME/profiles/web/`（read-only v1）。
- `dsh-snapshot.sh`：`tar czf` 当前 `/workspace` 后 `PUT /v1/blobs/workspace/snapshot.tar.gz`（agent/用户手动或定期调用；25 MiB 上限）。
- 两个脚本已随镜像安装到 `/usr/local/bin/`；本地可用 mock 控制面验证（见提交记录）。


## DSH launch token 的服务端交换（v1）

- 镜像 entrypoint 把 `dsh web` 的 stdout 写 `/tmp/dsh.log`，后台轮询 `?token=` 写入 `/tmp/dsh-token`（0600，不打印）。
- `WorkspaceDO` 用 `container.exec(['sh','-c','cat /tmp/dsh-token'])` 读 token，服务端 `GET http://container/?token=…`（`redirect: 'manual'`）换 `Set-Cookie`，只存 DO 内存。
- 转发请求（含 WS upgrade）删掉浏览器 cookie，只注入 DSH cookie；401 → 重交换一次 → 仍 401 → 重启容器一次。
- token 与 DSH cookie 都不进浏览器 URL，也不写日志（脱敏为 `token=***`）。
- 已知待实测：浏览器 `Origin` 与转发 Host (`container`) 的 `/api` 浏览器信任围栏可能 403，见 `docs/v2-saas-modules.md` §3.5 与私有仓库 README TODO。
