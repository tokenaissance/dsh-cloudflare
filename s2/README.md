# dsh-cloudflare-s2

DSH on Cloudflare 的 **S2 运行时包**：把持久面搬出容器（会话事件 → DO SQLite，附件/spill → R2，设置/凭据 → DO KV / Worker Secrets），容器里继续跑完整 `dsh --profile web`。

> 状态：v1。`s2/worker` 是裸 Worker + Access + DSH SPA（Worker + SessionDO + WorkspaceDO + 容器镜像），provider 包仍是接口骨架；未编译、未部署。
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
