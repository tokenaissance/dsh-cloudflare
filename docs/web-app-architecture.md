# dsh-cloudflare 的 web app 架构

> **定位**：`dsh-cloudflare` 是 DSH on Cloudflare 的产品仓库：一个 Cloudflare web app，用户在浏览器里使用装在容器中的 `dsh --profile web`，持久面按 **S2** 放在 Durable Objects / R2 / KV。
> **实现**：自研，`runtime/` 是 runtime provider 包 + Worker/DO。本文只定形状与取舍。
> **记号**：✅ 直证 ｜ 📄 自述 ｜ ⚠️ 推断 ｜ ❓ 未核实。

> 术语（S1/S2/S3、V1/V2、W0–W5）见 [`docs/glossary.md`](./glossary.md)。产品化路线（账户/计费/控制台/配额）见 [`docs/v2-plan.md`](./v2-plan.md)。

## 0. 一页结论

1. **两个 origin**：`app.example`（产品面：落地页、登录回调、健康检查、管理入口）与 `<handle>.app.example`（用户工作区，DSH 自带 SPA + `/api` + `/api/remote.mux`）。
2. **一个用户两个 DO**：`SessionDO`（会话事件表，永不唤醒容器）与 `WorkspaceDO`（持有唯一容器，`getTcpPort(8080).fetch(request)` 原样反代 HTTP + WS）。
3. **一用户一容器**，会话在容器内多路复用；`setInactivityTimeout(15 min)` 在无请求时停容器，WS/HTTP 活跃即保活（v1 不用 alarm 兜底，后续如需长 turn 再加）。
4. **持久面**：会话事件 → `SessionDO` SQLite；附件/spill → R2；设置/凭据 → DO KV + Worker Secrets；计费/账户 → 后置（v1 留 TODO）。
5. **认证**：**better-auth**（D1 session，cookie 域 `.dsh.example`）负责登录；Worker 校验 session cookie 后放行。DSH 自己的 launch token 是进程级的，`WorkspaceDO` 从容器输出捕获后**在服务端**换 cookie，并只在 DO 内存里保存、对转发请求注入（token 与 cookie 都不进浏览器 URL，详见 `docs/v2-saas-modules.md` §3.5）。CF Access 不再作为应用登录（可选做前置网关）。
6. **路由**：Worker 按 Host 分流；静态资源由 Assets 提供；`/v1/*` 是容器侧 provider 回调的控制面 API。

## 1. 目标形态

```
app.example                 -> Worker（better-auth 鉴权、落地页、/health、/v1 控制面）
<handle>.app.example        -> Worker -> WorkspaceDO -> Container(dsh --profile web)
```

- 产品面 V2：落地页、`/health`、better-auth 登录、`/app` 控制台（账户/用量/账单/API key）；见 `docs/v2-plan.md`。
- 工作区面完全由 DSH 提供：SPA、`/api`、`/plugins/*`、`/api/remote.mux`（WS）。
- 多租户边界：容器 root 不降权（Cloudflare 文档明确），所以**一租户一容器**是硬边界。

## 2. 请求路径

1. 浏览器 → `https://<handle>.app.example`（better-auth session cookie 校验）。
2. Worker：校验 `cf-access-authenticated-user-email`；按 host 取 handle；`WORKSPACE.idFromName("ws:"+handle)`。
3. `WorkspaceDO`：用 `ctx.container`（Durable Object Container API）启动并保活容器，然后 `getTcpPort(8080).fetch(request)` 原样转给容器（含 WS upgrade）。
4. 容器内 `dsh --profile web`：处理 SPA、REST、WS mux；工具在容器内执行。
5. 容器侧 provider → `https://api.app.example/v1/*` → Worker → `SessionDO`（事件）/ R2（blob）/ KV（凭据）。
6. 模型出网：容器 `enableInternet=false`，只经 Worker 的出网代理（后续 W3）注入 AI Gateway token。

## 3. 组件

| 组件 | 职责 | 状态 |
|---|---|---|
| Worker（`runtime/worker/src/index.ts`） | 鉴权、Host 分流、`/v1` 控制面 | v1 已写 |
| `SessionDO`（`session-do.ts`） | 会话事件表（SQLite）、`expectedNextSeq` CAS、列表 | v1 已写 |
| `WorkspaceDO`（`workspace-do.ts`） | `DurableObject` + `ctx.container`：start / `setInactivityTimeout` / `getTcpPort(8080).fetch`（HTTP + WS），健康探测 | v1 已写 |
| Container 镜像（`containers/dsh/Dockerfile`） | node:24 + dsh `0.2.2-rc.1`，entrypoint `dsh web --port 8080` | v1 已写 |
| `runtime/packages/session-persistence-do` | `ctx.sessionPersistence` provider | 接口骨架，TODO |
| `runtime/packages/attachment-r2` / `spill-r2` | 附件 / spill 的 R2 provider | 接口骨架，TODO |
| `runtime/packages/credentials-kv` / `storage-do` | 凭据 / 存储 provider | 接口骨架，TODO |
| 出网代理（Worker） | 白名单 + 注入 AI Gateway token | 未写（W3） |
| R2 备份（W2） | `$DSH_HOME` 快照/恢复 | 未写 |

## 4. 关键决策

- **a. 前端用自研极简壳**：工作区 UI 就是 DSH 的 SPA；产品面 v1 只有落地页 + 跳转，等需要账户/计费时再单独加一个轻量控制台。
- **b. 子域而非路径前缀**：DSH 的 SPA、WS、cookie 都按单 origin 设计；`<handle>.app.example` 用通配 DNS + better-auth session（cookie 域 `.app.example`），避免 base path 与 WS 路径的坑。
- **c. 一用户一容器**：容器 root 不降权、冷启动 1–3 s，一会话一容器是 10 倍冷启动换 DSH 已做的多路复用，不划算。
- **d. 认证**：better-auth 负责身份（cookie 域 `.app.example`）；DSH 的 launch token 由 `WorkspaceDO` 在服务端交换成 cookie、仅存 DO 内存并注入转发请求，浏览器 URL 里没有 token；两层认证互不替代。
- **e. 持久面分工**：DO SQLite（事件、单写者）+ R2（附件/spill/大事件/备份）+ KV/Secrets（设置、凭据）；D1 只在将来做账户/计费时引入。
- **f. 出网**：只 HTTP/HTTPS 可拦截；`enableInternet=false` 时 git+ssh、裸 TCP 全断，所以容器内 git 必须走 https + token，npm 走代理。

**图**：[S2 架构图](s2-arch.png)（源 [`diagrams/s2-arch.elements.json`](../diagrams/s2-arch.elements.json)）｜[S2 时序图](s2-seq.png)（源 [`diagrams/s2-seq.elements.json`](../diagrams/s2-seq.elements.json)）。

## 5. 落地顺序

| 阶段 | 内容 | 验收 |
|---|---|---|
| W0 | Worker + SessionDO + WorkspaceDO + 容器镜像 | `wrangler dev` 下 `/v1/sessions` 可读写；子域请求到达 DSH |
| W1 | 容器反代 + better-auth 登录 | 浏览器打开子域能看到 DSH SPA，WS mux 正常 |
| W2 | `$DSH_HOME` → R2 备份/恢复 | 容器被停后重启，会话列表与历史仍在 |
| W3 | provider 接上（S2a 影子写 → S2c 切主） | 事件同时写 DO 与本地，切主后 DO 是唯一真相 |
| W4 | 出网代理 + 密钥注入 | 容器内无真 key，未白名单域名不可达 |
| W5 | 账户/计费/控制台（后置） | 多租户开户、配额、账单 |

## 6. 风险

1. **快照依赖**：容器快照只在 `durable_object` policy 下可用且是 public beta，只当缓存，不作为持久层。
2. **容器被停**：丢进程态（PTY、job、在跑的 turn），历史在 DO；UI 要如实提示。
3. **冷启动**：1–3 s 容器 + dsh 启动时间未实测（❓），首字节预算按 3–8 s 设计。
4. **出网白名单**：128 entry = 最多 64 hostname，git/npm/API 要收敛。
5. **版本偏斜**：部署会替换运行中实例（按 policy），需要 `/version` 与兼容窗口。
6. **better-auth 与子域**：通配 DNS + 每子域证书；cookie 域 `.app.example` 与 `SameSite` 需实测（❓）；DSH cookie 的 authority 绑定（`sha256(authority)`）与 Host 透传要实测，避免 `container` 与真实域名两套 cookie 名。

## 7. 复核发现（2026-11-15）

> 数据持久化覆盖矩阵见 [`docs/durability-matrix.md`](./durability-matrix.md)。

> 完整复核（cs-infra + clean-architecture）见 [`docs/reviews/2026-11-15-s2-s3-review.md`](./reviews/2026-11-15-s2-s3-review.md)；结论 **pass**（P0 全关，P1 见该文）。

对着代码与 Cloudflare 事实复核 S2/S3 方案，共发现 7 处：5 处待补（下），2 处已修（本节末）。

1. **provider → Worker 的鉴权缺口（S2 必须补）**：Worker 当前只信任 `cf-access-authenticated-user-email`（浏览器请求带）。容器侧 provider 调 `/v1/*` 时没有这个头，会 401。需要**每容器服务令牌**：`WorkspaceDO` 启动容器时签发 `DSH_S2_TOKEN`（HMAC 或 KV 记录），Worker 校验后映射回用户；令牌随容器停止作废。
2. **provider 出网（S2 的 W3 依赖）**：`enableInternet=false` 时，容器调 `api.app.example/v1` 也是出站 HTTP，必须落在 `interceptOutboundHttp` 白名单里、并让容器信任 Cloudflare CA；拦截在容器停止后失效、每次 start 重注册。W0/W1 可以先用 `enableInternet=true` 跑通，W3 再收紧。
3. **工作区文件不在 W2 覆盖范围**：W2 只备份 `$DSH_HOME`；agent 实际编辑的目录（worktree）也在容器临时盘上。容器重启会丢改动。需要单独的工作区持久化（R2 快照/恢复，或按会话从 git 重新拉取），并在 UI 上说明。
4. **`profiles/node_modules` 跳过的前提**：若 R2 备份沿用"跳过 node_modules"，容器镜像必须**预装** profile 依赖（v1 的 `bundle-s2` + dsh 全局包），否则恢复后 dsh 起不来。v1 不做运行时装插件，可跳过用户级 node_modules，但要写进镜像与备份文档。
5. **单写者租约尚未实现**：`SessionDO` 只有事件表，没有 `writers`/epoch 栅栏；provider 的 `open(write)` 必须在 DO 里原子占位、`close` 释放，第二写者返回 `SessionAlreadyOwnedError`。S2 切主前补上。

### 复核中已修复的两处实现错误

6. **容器 API 用错**：`WorkspaceDO` 原来继承 `@cloudflare/containers` 的 `Container` 基类（`defaultPort`/`sleepAfter` 字段）。当前官方文档已是 **Durable Object Container API**：`DurableObject` + `ctx.container.start({image, instance, enableInternet, env})` + `setInactivityTimeout()` + `getTcpPort(8080).fetch()`；wrangler 配置也从 `[[migrations]]` 改为 `[exports.*]` + `scheduling_policy = "durable_object"` + `[containers.images.dsh]`。已按新 API 重写。
7. **容器绑定地址非法**：DSH 的 `--host` 拒绝 wildcard（`0.0.0.0`，源码 `web-app/src/startup.ts`），原 Dockerfile 的 `ENTRYPOINT dsh web --host 0.0.0.0` 会直接报错。已改为 `entrypoint.sh` 用 `hostname -i` 取容器自身地址再启动。

S3 复核：架构与 ExecArm 协议一致（控制 WS + 数据 WS、有界输出、断连不重放）；但 **S3 同样需要工作区持久化**（ExecArm 容器也是临时的），且 S3 v1 放弃运行时装插件。S3 仍按 Gate 0 结论不排期。
