# DSH 用户数据的持久化覆盖矩阵（S2）

**问题**：S2 把 DSH 跑在容器里，容器盘是临时的。DSH 会写哪些"用户耐久数据"，是否都能落到 Cloudflare 的 DO SQLite / R2 / KV / Secrets？

**证据基线**：DSH checkout `0.2.2-rc.3` 的源码与 `docs/subsystems/{persistence,storage,attachment,spill,settings,credentials}.md`；以及本机真实 `~/.dsh` 布局（`sessions/`、`storages/`、`attachments/`、`profiles/`、`logs/`、`.credentials.yaml`、`env`）。

## 结论

| 类别 | 状态 |
|---|---|
| 会话事件日志 / 投影缓存 / storage kv / 附件 / spill / 凭据 | **已覆盖**（provider 落到 DO SQLite、R2、KV） |
| 用户 profile 配置（模型默认、MCP、插件开关） | **v1 只读 + R2 快照**（`dsh-restore.sh` 拉 `profile/cordis.patch.yml`；编辑暂不开放） |
| 工作区文件（agent 编辑的仓库） | **已实现**（`dsh-snapshot.sh` 上传 tar.gz，`dsh-restore.sh` 冷启恢复） |
| `$DSH_HOME/env`（手工导出的密钥） | **半缺口**（应改 Worker Secrets，不落容器盘） |
| DO SQLite 10 GB / KV 最终一致 / 事件归档 | **约束**（见 §4） |
| 日志 / 匿名 ID / 浏览器草稿 | **无需持久**或可重建 |

## 1. DSH 的持久面清单（源码直证）

| # | 数据 | 本地路径 | 写入方 | 需要持久 | S2 目标 | 状态 |
|---|---|---|---|---|---|---|
| 1 | 会话事件日志（真相源） | `sessions/<projectKey>/<sessionId>/v*.jsonl.zstd` | `session-persistence-jsonl` | 是 | `SessionDO` SQLite（`runtime/worker/src/session-do.ts`） | ✅ 已实现 |
| 2 | 会话投影缓存（标题、列表索引） | `storages/session_projcache/**` | `storage-json` | 是（可由事件重建） | `storage-do`（DO KV） | ✅ |
| 3 | 其他 storage kv（workspace 注册表、schedule、模型目录等） | `storages/<domain>/**` | `storage-json` | 是 | `storage-do`（DO KV） | ✅ |
| 4 | 凭据 | `.credentials.yaml` | `credentials-local` | 是（敏感） | `credentials-kv`（KV）+ Worker Secrets | ✅（一致性见 §4） |
| 5 | 附件（图片/文件） | `attachments/v1/**` | `attachment-local` | 是 | `attachment-r2` | ✅ |
| 6 | spill（大工具输出） | 配置 root；默认是系统临时目录 `dsh-spill-*` | `spill-local` | 是（可由事件重建） | `spill-r2` | ✅ |
| 7 | 用户 profile 配置 | `profiles/<name>/cordis.patch.yml`、`package.json`、`pnpm-*.yaml`、`.plugin-manager/`、`node_modules/` | `config-editor` / `plugin-manager` | 是（用户可见设置） | **无 provider** | ❌ 缺口 |
| 8 | `env`（`export DEEPSEEK_API_KEY=...`） | `$DSH_HOME/env` | 手工/安装脚本 | 是（敏感） | 应迁到 Worker Secrets | ⚠️ 需调整 |
| 9 | 工作区文件（被编辑的仓库） | 项目目录（不在 `$DSH_HOME`） | tools（fs/bash） | 是 | **无**（W2 计划：R2 快照） | ❌ 缺口 |
| 10 | 日志 | `logs/**` | dsh | 否（可观测） | Workers Logs / R2（可选） | ⚠️ 可选 |
| 11 | 匿名用户 ID | `.anonymous-user-id` | 遥测 | 否 | 可丢弃/重建 | ✅ 无需 |
| 12 | 浏览器草稿、客户端状态 | 浏览器/OS 临时 | client | 未接受前不持久 | 浏览器本地 | ✅ 无需 |

> 说明：settings 的编辑**不是**独立存储——`docs/subsystems/settings.md` 明确它通过 Cordis patches 持久化（即 `cordis.patch.yml`），所以归入 #7。

## 2. 覆盖缺口

### 2.1 用户 profile 配置（v1 只读，已实现）

- `config-editor` 把设置写进 `profiles/<name>/cordis.patch.yml`；`plugin-manager` 还写 `package.json`/`.plugin-manager/`。
- v1：容器冷启动时 `dsh-restore.sh` 从 R2 拉 `u/<user>/profile/cordis.patch.yml` 覆盖到 `$DSH_HOME/profiles/web/`；**UI 不开放设置编辑**（配置以镜像 + 该快照为准）。
- v2（未做）：设置变更时把 `cordis.patch.yml` 上传回 R2，支持在线编辑。

### 2.2 工作区文件（v1 已实现 tar 快照）

- agent 编辑的仓库在 `/workspace`，不在 `$DSH_HOME`。
- 冷启动：`dsh-restore.sh` 从 R2 拉 `u/<user>/workspace/snapshot.tar.gz` 解到 `/workspace`（无快照则空工作区）。
- 上传：容器内 `dsh-snapshot.sh`（agent 或用户在停止前/定期调用）→ `/v1/blobs/workspace/snapshot.tar.gz`；R2 侧按用户前缀隔离。
- 限制：单文件 25 MiB（blob 上限）——大仓库需要 manifest + 分片（v2）。

### 2.3 `$DSH_HOME/env`（P1/P2，安全）

- 这是明文密钥文件；容器盘丢失会丢，留下则违反"密钥不进容器"。
- **修法**：密钥只放 Worker Secrets；容器通过服务令牌访问 `/v1/credentials`，不写 `env`。

## 3. 已覆盖部分的实现要点

| provider | 后端 | 语义 |
|---|---|---|
| `session-persistence-do` | `SessionDO` SQLite（`events` 表） | 只追加；`expectedNextSeq` CAS；`writers` 租约；append 上限 4 MiB/2000 事件 |
| `storage-do` | `SessionDO` 的 KV 表（`storage` 表） | `get/put/delete/list`，按 domain 分隔 |
| `credentials-kv` | KV（`u/<user>/<key>`） | 读穿透；写入 204 |
| `attachment-r2` | R2（`u/<user>/attachments/...`） | 流式上传/下载，25 MiB 上限 |
| `spill-r2` | R2（`u/<user>/spill/<session>/...`） | `saveText` 原样写入，返回 R2 locator |

## 4. 约束与风险（必须写进 SLO/运维）

1. **DO SQLite 10 GB/对象**：事件不归档会撞上限；需要"热事件在 DO、冷段归档 R2"（`docs/do-sqlite-schema.md` §6）。
2. **KV 最终一致**：跨 colo 写入可能最多 60 s 才可见；凭据"写后立即被容器读"可能读到旧值。缓解：写后重试/同 colo；或把凭据放到 DO（强一致）。
3. **DO 内存 128 MB**：`read` 不能一次返回全量；按 500–2000 事件分页（已实现）。
4. **R2 强一致**（新对象读己之写），附件/快照可依赖。
5. **导出**：`session-log-export` 依赖 JSONL 物理形态；DO provider 必须能流式生成 JSONL（`docs/do-sqlite-schema.md` §5）。

## 5. 验证方法

```bash
# 本机真实 home 布局（rc.3）
ls -la ~/.dsh
# sessions / storages / attachments / profiles / logs / .credentials.yaml / env
grep -n "cordis.patch.yml" docs/subsystems/settings.md      # settings 走 Cordis patches
grep -n "attachments/v1" docs/subsystems/attachment.md      # 附件路径
grep -n "session-<hash>" docs/subsystems/spill.md           # spill 默认 root
```

## 6. 结论

- **会话/设置数据面**（事件、storage、附件、spill、凭据）可以全部放进 DO SQLite + R2 + KV：provider 已覆盖，冒烟 7/7 通过。
- **还剩两类真正的用户耐久数据没有落点**：profile 配置与工作区文件。前者建议 v1 只读、v2 做 R2 profile 快照；后者是 W2 的核心。
- 只要把这两条补上，"用户耐久数据全部在 Cloudflare 持久层"成立；否则容器一停，用户会丢设置和代码。
