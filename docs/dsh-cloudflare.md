# DeepSeek Harness 部署到 Cloudflare 的方案调研

**对标**：一个内部参考实现（下称参考实现）在 Workers + Durable Objects + Containers 上的落地形状；已有内部长文，本文不再重复其论证。
**方法**：读 DSH 源码（`deepseek-harness`，`0.2.2-alpha.2`，git `5bda6f45`）、Cloudflare 官方文档（2026-11 抓取）、参考实现的 `wrangler.example.jsonc` 与 `docs/*`。**没有部署、没有起容器、没有改 DSH 代码。**
**记号**：✅ 文档/源码直证 ｜ 📄 源码或文档自述、未独立复现 ｜ ⚠️ 我的推断 ｜ ❓ 未核实
**复核**：2026-11-15 已按官方文档逐条复核本文引用的 Cloudflare 事实（73 条断言 / 19 页来源），差异见 [`docs/cloudflare-facts-2026-11.md`](cloudflare-facts-2026-11.md)。

![DSH on Cloudflare — 目标架构 / 模块切分 / 落地路线](dsh-cloudflare.arch.png)

*图：上＝三面一协议的目标架构，中＝192 行的切分，下＝存储落法 L1→L2→L3（图上标为 S1→S2→S3）。编号含义见 [`docs/glossary.md`](glossary.md)。可编辑源：<https://app.excalidraw.com/s/9Zq6XgRe98z/48CDWwW7yTR>*

---

## 0. 一页结论

1. **DSH 不能照搬 参考实现 的"loop 住 DO"形状。** 参考实现 的 loop 是 参考实现的 agent 循环是一小段 JS，可以直接跑在 workerd；DSH 的 loop 是一个 Node ≥24.9 进程：Cordis 插件树从 `$DSH_HOME/profiles/*/node_modules` 里 import、`node:http` 监听、WebSocket mux、JSONL 会话文件 + `flock(2)` 单写者租约、`node-pty`/`koffi`/Landlock 原生件、pnpm 装插件。Workers 的 `node:fs` 是内存 VFS（`/tmp` 每请求清空），`node:child_process`/`node:sqlite`/`node:worker_threads` 是非功能 stub ✅。**DSH 的身体只能在 Cloudflare Container 里。**
2. 所以现实方案是 **"容器里的 dsh + 容器外的 Cloudflare 控制面"**，不是"重写 DSH"。控制面借 参考实现 的五件东西：DO 单写者 + 七层反代、DO alarm 保活、`interceptOutboundHttp` 做密钥与出网、R2 做 `$DSH_HOME` 备份、副作用前先落 intent。
3. 路线：**A（一任务一容器，`--profile headless`）→ B（整机托管 `dsh --profile web`）**；C′（host 留在便宜机器、CF 容器当执行臂，做成 `packages/ssh` 的 HTTP 版）留作规模化降本；**C（loop 在 DO）与 D（纯 Worker）不做**——C 是重写控制面，D 已经被上游自己试过（浏览器 Web Worker 版），其文档化的 stub 清单正好就是阻塞清单。
4. 真正的难点只有一个：**`$DSH_HOME` 的持久性**。Cloudflare 容器盘是临时的，快照是 beta/30 天/只存文件系统；而 DSH 的全部真相都在这个目录里，且会话日志靠 `flock` 独占租约保证"单写者"。B 方案成立与否 = 你能不能让这个目录可恢复，同时不破坏它的锁语义。
5. 成本不是瓶颈：`basic`（1 GiB / 4 GB）**常驻约 $7.3/月**，10 分钟回收的按需模式下约 **$0.01/活跃小时**（CPU 另计 $0.072/vCPU·h）。贵的是冷启动与状态恢复，不是算力。

---

## 1. 对齐：参考实现在 Cloudflare 上的形状

```
Browser ──HTTPS──> Worker（Nitro：SSR/REST/auth/D1）
                     │ DO RPC
                     ├─ DO AgentSession（1 用户 1 个）：agent 循环、模型调用、会话 SQLite、alarm 调度
                     └─ DO Sandbox（1 会话 1 个）：持有唯一 Container
                           └─ Container：/workspace（临时盘）、bash/git/npm、exec 默认 30 s
旁路：R2 工作区备份 / D1 业务库 / BROWSER / AI Gateway / Worker Loader(exec) / version_metadata
```

它成立的三条前提（后面逐条对照 DSH）：
- **状态与计算分离**：容器盘临时，durability 由 DO SQLite（转录）+ R2（工作区）承担；
- **容器只当执行面**：无 worker、无 mount、无"机器"语义，所以它明确否决"agent 跑在容器里、状态放容器盘"；
- **alarm 当保活**：容器内代码不算活动，长任务必须靠 alarm 反复唤醒。

---

## 2. DSH 是什么形状（决定方案的五条事实）

### 2.1 它是 Cordis 插件树，不是一个可裁剪的库

- 运行中的 `dsh` = 按 profile 组装的插件树；五个模板：`web` / `headless` / `sdk` / `sdk-minimal` / `acp`（`packages/util/official-bundles/src/bundles.ts:10-26`），`desktop` 由 Electron 独占、CLI 拒绝（`apps/cli/src/args.ts:83-87`）。
- 插件是**从 profile 目录的 `node_modules` import 的 npm 包**，`dsh plugin` 用 pnpm 增删；`dsh-hmr` 还 watch 配置与模块 ✅（`apps/cli/README.md:46`、`packages/boot/hmr/src/watch-config.ts:4,47`）。
- 模型适配器、工具注册表、会话日志、agent loop **全是插件**——所以"换 provider"是官方形状（见 C′），但**"不用 pnpm、不用可写盘"不是**。

### 2.2 Host 是 `node:http` + 一个 WebSocket mux，单用户

- `dsh --profile web` 起 `ctx.webServer`：`node:http`（可选 https），默认 `127.0.0.1:3080`，路由由插件注册；API 的流全部走 WS mux，**不把 SSE 当作 API 传输** ✅。
- 浏览器与 host 的主通道是 **WebSocket `/api/remote.mux`**（Typert Remote：`ready`/`emit`/`waterfall`/`cancel`；`packages/api/gateway/src/stream-protocol.ts:7`）。一元 RPC 走 `/api` 的 POST JSON；客户端插件包走 `/plugins/*`；SPA 走 fallback ✅。
- **认证是单用户的**：进程启动生成随机 token → 浏览器换一枚绑定 authority 的签名 HttpOnly cookie；HMAC 密钥存在 `$DSH_HOME/.credentials.yaml` ✅（`packages/client/connection/src/browser-auth.ts`）。"多 principal"只是同一 owner 下的非 owner Peer（liveshare），**不是多租户身份**。
- 已经为"反向代理部署"准备好了开关 ✅（`packages/bundle/web-app/src/startup.ts`）：
  `--host`（拒绝 wildcard，只收具体地址；文档举例"容器自己的 Pod 地址 `hostname -i`"）、`--port`、`--public-url`（前缀剥离代理）、`--trusted-host`（额外放行的 Host）、`--tls-cert/--tls-key`、`--no-open`。

> 推论：**把 dsh 放进容器、由 DO 反代，不用改 DSH 一行**。但"多租户"必须由容器外的 Worker 提供身份；每个容器仍是一个 owner。

### 2.3 状态是"文件 + flock 租约"，都在磁盘上

- 会话日志：`<home>/sessions/<projectKey>/<sessionId>/<generation>.jsonl.zstd`；追加式、按代号、独占发布、从不改旧文件 ✅（`docs/architecture.md` §Session log）。
- **单写者租约 = 会话目录里的 `flock(2)`**（Windows 用命名内核信号量），由原生 addon 提供 ✅（`packages/session/session-persistence-jsonl/src/lease.ts`）。
- 其余：`<home>/storages/`（storage-json）、`<home>/attachments/v1`、`<home>/.credentials.yaml`（原子写 + 文件锁 + chokidar）、`<home>/profiles/<name>/node_modules`（pnpm）；`storage-sqlite`/`session-query-sqlite` 用 `node:sqlite`，而 **web profile 故意用 `:memory:` + `openAt: never`** ✅（`packages/bundle/web-app/cordis.patch.yml:26-30`）。
- `ctx.sessionPersistence` 是**声明的 seam**（`create/open/stat/list` + `SessionHandle{read,append,flush,close}`），官方明说"out-of-tree providers may implement the same service contract" ✅（`packages/session/session-persistence/src/index.ts:144-210`、`docs/subsystems/persistence.md:7`）。

> 推论：**"把 DSH_HOME 放到 R2(FUSE) 上"不成立**——`flock` 在对象存储 FUSE 上没有意义，DSH 的发布语义（独占创建 + 原子改名 + 代号）也依赖本地语义。要么同步（S1）、要么换后端（S3）。

### 2.4 执行面可换，而且已经有一套"远程 POSIX"

- 机器接触面全是 seam：`ctx.fs`、`ctx.subprocess`、`ctx.shell`、`ctx.terminals`（PTY）、`ctx.sandbox`（只约束**文件效果**，`read-only`/`workspace-write`/`danger-full-access`）、`ctx.jobs`、`ctx.lsp` ✅。
- 架构文档明说：**"Filesystem and subprocess providers share one execution world… pointing them at a remote sandbox moves Bash, PTY, and LSP with them"** ✅，代码里也有 `subprocess/src/index.ts:95-96` 的"executable paths belong to one execution world"。
- `packages/ssh/*` 是现成样板：`ssh`（连接）+ `fs-ssh` + `subprocess-ssh` + `sandbox-ssh` + `ssh-helper-runtime`；helper 在远端跑"trusted local providers"，**控制通道走独立的 fd 7 / TLS 隧道，而不是混在 stdout 里** ✅（`docs/subsystems/ssh.md`）。
- 边界：sandbox seam 明确**不是**容器 seam（"Containers, microVMs, and remote execution replace the surrounding capability seam instead"，`packages/sandbox/sandbox/src/index.ts:2-4`）；`ctx.fs`/`ctx.subprocess` 是**单 provider 注册**（重复 provide 直接抛错），不是多 provider 注册表。
- 原生件：`node-pty`（PTY/持久终端）、`koffi`（FFI，Windows 文件身份/进程控制）、`@deepseek-ai/node-addon-system`（Landlock launcher + `flock`，预编译）、`@vscode/ripgrep`（glob/grep）✅。

### 2.5 上游已经试过两条"另一边"的路，结论都在仓库里

| 实验 | 是什么 | 结局与教训 |
|---|---|---|
| **E2B 远程执行 provider** | 一套远程 fs/subprocess/sandbox，Harness 留在本地 | **已删除**。原因：PTC 需要"独立于程序 stdin/stdout 的双向控制通道"，E2B SDK 只给标准流，且**即使消费者背压也完整缓存 stdout/stderr**，导致宿主内存不可约束 ✅（`2026-09-11-remove-e2b-providers.md`）。重引入条件是一张清单：共享文件/进程坐标、策略落地、有界传输保留、控制进度独立、精确闭流、受管取消、断连不重放 |
| **browser Web Worker 运行时** | 整棵插件树跑在一个 Web Worker 里，内存 VFS + `node:*` shim，postMessage 当 HTTP 隧道；**已作为静态预览部署在 Cloudflare Pages** 📄 | 它把"没有 OS"的代价写成了清单：`node:net`/`node:sqlite`/`node:worker_threads`/`node:dns`/`node:vm` 是结构 stub、无原生 TLS 监听、`execa`/pnpm 拒绝、会话日志只能明文（无 zstd 编解码器）、配置修改只在 Worker 生命周期内有效 ✅（`packages/experimental/webworker-runtime/README.md` "Known Limitations"） |

> 这两条正好界定了 D（纯 Worker）的上限：**它就是 DSH 在"没有 OS"时的退化形态**——单用户、内存态、无真网络/无真子进程。可以上线（Pages 上已经有了），但不是一个 coding harness。

---

## 3. Cloudflare 侧的硬约束（2026-11 官方文档）

| 约束 | 事实 | 对 DSH 的含义 |
|---|---|---|
| 容器 = 一台 VM，1:1 挂在一个 DO 上 | `ctx.container.start({image, instance, enableInternet, env, entrypoint, containerSnapshot})` ✅ | "一人一容器" = "一人一 DO" |
| 磁盘临时 | 睡下→再启回到镜像原始盘；快照是 public beta（只存文件系统、30 天 TTL、≤20 GB；不可变、不可跨镜像、无 list/delete API、beta 期免费、不支持 jurisdiction），且**仅 `durable_object` policy 支持**——`default` 已弃用，不能创建/恢复快照 ✅ | `$DSH_HOME` 会丢；S2 是 beta 依赖 |
| 进程 API 是真的 | `exec(cmd[], {stdin,stdout,stderr,cwd,env,user,signal,pty})` → `ExecProcess{stdin,stdout,stderr,pid,isPty,exitCode,kill,resize}`，**无内建超时** ✅ | 有 PTY、有流、有 exitCode；比 参考实现当年强 |
| **没有额外 fd** | `exec` 只给三条标准流；控制面要么复用流、要么走 `getTcpPort` 的套接字 ✅ | E2B 的死因在这里同样成立：PTC/`run_code` 的控制通道要自己设计 |
| `output()` 全量进 DO 内存 | 文档明确：`output()` 把输出放进 DO 内存，大输出要自己流式读 ✅ | 同一个"无界缓存"陷阱，必须边读边转 |
| HTTP/WS 入口 | `getTcpPort(8080).fetch(request)`；"return the port response directly to preserve the WebSocket upgrade" ✅ | 整个 `dsh web` 可以原样反代 |
| 活跃判定 | DO 处理请求/跑 alarm/流式响应/持有 `accept()` 的 WS 时容器保活；**容器内代码不算活动**；`setInactivityTimeout` ≤6 h ✅ | 长 turn 必须挂 alarm 心跳 |
| 实例可被平台停 | 无固定最长运行时间；停之前 SIGTERM 最多等 15 min，再 SIGKILL ✅ | 必须"随时被杀→重启→恢复" |
| 冷启动 | 官方口径 1–3 s ✅ | 叠加 dsh 启动 ❓，首字节预算 3–8 s |
| 部署不换 warm 实例 | **分 policy**：`default` 已弃用，部署会用 rollout 替换运行中实例（默认 10%→100% 步进，逐实例 SIGTERM→最多等 15 min→SIGKILL）；`durable_object` policy 才由应用代码决定何时换实例。运行中 `start()` 抛错 ✅ | "新镜像只对新实例生效"**只在 `durable_object` policy 下成立**；版本偏斜是常态，要 `/version` |
| DO 限额 | 每对象 10 GB；CPU 30 s/请求（可调 5 min）；**每请求 6 条同时出站连接** ✅ | 反代不烧 CPU，但"再扇出"要数 |
| Workers 的 Node | `node:fs`=内存 VFS；`node:child_process`/`node:sqlite`/`node:worker_threads`=非功能 stub；`net/http/streams/crypto/zlib` 是真的 ✅ | host 不能进 Worker |
| 计费 | 含 25 GiB·h / 375 vCPU·min / 200 GB·h；内存 $0.0000025/GiB·s、盘 $0.00000007/GB·s、CPU $0.000020/vCPU·s、出网 $0.025/GB ✅ | 见 §9 |

---

## 4. 四种拓扑

### A. 任务型 runner（一任务一容器，`--profile headless`）

```
Browser/CI ─> Worker（鉴权/限流/建任务）
                └─> DO Task（名字 = taskId）：start 容器 → exec `dsh --profile headless "…" --json`
                       ├─ 逐行 NDJSON → 转 SSE/WS 推给浏览器（**边读边转，不调 output()**）
                       ├─ 结束 → git diff / 产物 → R2 → 回传 → destroy
                       └─ alarm 每 60 s：还在跑就续命，否则收尾
```

- **改 DSH**：0 行。镜像 = `node:24-trixie-slim` + `bash git ripgrep` + `npm i -g @deepseek-ai/dsh@<pin>`；入口 `sleep infinity`，任务用 `container.exec` 起。`headless` 本来就支持 `--json`（NDJSON 事件）、`--session-id`（续跑）、`--permission-mode`、`--add-dir` ✅。
- **能力**：真 Linux、模型走 AI Gateway、结果可 diff、成本按任务计。官方有同形状的参考（Claude Code / Codex / Pi 的 "coding agent runner"）✅。
- **不能**：多轮实时交互、跨任务会话、常驻服务。
- **适用**：PR 机器人、批量重构、CI 修复、定时巡检。**这是 P0，两周内可上线。**

### B. 整机托管 `dsh --profile web`（产品形态）

```
Browser ─TLS─> Worker（Access/自有 IdP；**每沙箱一个子域**）
                 └─> DO Session（名字 = userId）
                        ├─ start 容器；setInactivityTimeout(10–30 min)
                        ├─ getTcpPort(8080).fetch(request)  ← HTTP + WS upgrade 原样透传
                        ├─ alarm：turn 中每 60 s 续命；空闲前把 $DSH_HOME 同步到 R2
                        └─ 容器：`dsh --profile web --no-open --host <容器IP> --port 8080
                                   --public-url https://<id>.app.example --trusted-host app.example`
```

- **改 DSH**：0 行；要写的是 Worker/DO 与 `$DSH_HOME ⇄ R2` 的搬运。
- **能力**：完整 GUI、工具、PTY、subagent、插件；一个容器可跑多 session，所以是"一用户一容器"。
- **不能**：容器被杀那一刻的内存态（正在跑的 turn、PTY、后台 job）全丢；恢复 = 会话日志重放 + 用户重连。
- **四个关键决策**：
  1. **路由用子域，不用路径前缀。** `--public-url` 支持前缀剥离，但 SPA、`/plugins/*`、`/api/remote.mux` 都在同一 origin 下，路径前缀要处理 base path 与 WS 路径，风险不值当；`<id>.app.example` + 通配 DNS 更稳。
  2. **身份在 Worker，不在 DSH。** DSH 只有单用户 launch-token/cookie；多租户要 Worker 先认证，再把请求转给"该用户的 DO"。
  3. **`$DSH_HOME` 的所有权**：容器是唯一写者，R2 是副本；同步用 manifest + 逐文件 PUT + 最后写 manifest + 水位 + 跳过 node_modules/缓存（`workspace-backup` 形状），恢复时按需只拉当前会话目录。
  4. **回收**：`setInactivityTimeout` 取 10–30 min；WS 连着 ≈ 容器不睡（活跃判定），所以 UI 要有"离开即断"，这是隐性成本。

### C. loop 在 Worker/DO、执行在容器（参考实现 的形状）

| 阻塞点 | 证据 | 后果 |
|---|---|---|
| 插件树从磁盘加载 | profile 的 `node_modules` + pnpm + HMR watch ✅ | 必须"全打包进 bundle"，等于重做分发 |
| 会话日志是文件 + flock 租约 | `lease.ts` ✅ | 要实现 `SessionPersistence` 的 DO/R2 版，并重表达代号/原子发布/租约 |
| 子进程是能力 | `ctx.subprocess` 本地实现 ✅ | Worker 只有 stub，必须整体换远程 provider |
| 原生件 | node-pty/koffi/Landlock/flock ✅ | Worker 无 |
| 预算 | DO 30 s CPU/请求、6 条出站连接 ✅ | 上下文组装/压缩/token 计账都在 DO 里烧 CPU，贵且受限 |
| 其他 off-seam 依赖 | session persistence、spill-local、skill-filesystem(`fs.watch`)、HMR、Web 工作区文件视图 ✅ | 都要一起搬 |

> 结论：C 不是移植，是**用 TS 重写一个 DSH 兼容的控制面**。除非目标是"无 shell 的纯 API agent"，否则不做。

### C′. host 留在便宜机器、CF 容器当"执行臂"（规模化降本）

```
便宜常驻 host（VPS/另一家容器）：dsh --profile web 或 headless
        └─ 新的 remote-exec provider（照 packages/ssh/* 写，传输换成 DO RPC/HTTP）
              └─> Worker/DO ──> Container（只有 bash/git/PTY/文件，不装 dsh）
```

- **要改 DSH**：写一个 provider 家族（`ctx.fs` + `ctx.subprocess` + `ctx.terminals` + `ctx.sandbox` 的远程实现），照 `ssh/*` 四个包抄。
- **为什么值得**：GUI/host 常驻极便宜，CF 容器只在真要跑命令时醒；一个 host 可以挂多个执行臂（不同仓库/区域）。
- **设计要点（来自 E2B 的墓志铭）**：控制通道**不能**混进 stdout；CF 的 `exec` 没有 fd 7，所以要么用 `getTcpPort` 开一条独立连接，要么在容器里跑 helper、用帧复用 + 通道级流控；输出必须**有界保留**（`output()` 全量进 DO 内存，等于 E2B 的失败模式）；断连**不重放**（"a connection loss cannot justify replaying a possibly executed program"）。
- **不要走 SSH**：`wrangler containers ssh` 是账号凭据 + 人工通道 ✅，不是生产 seam。

### D. 无容器（纯 Worker）

已被上游的 Web Worker 运行时走过（Pages 上静态预览 📄）。代价清单：单用户、内存 VFS、无真网络/无真子进程、无原生 TLS、`execa`/pnpm 拒绝、日志明文、配置只活在 Worker 生命周期内。**只对"模型 + 远程 API"型产品成立。**

### 决策矩阵

| | 改动量 | 能力 | 成本 | 风险 | 结论 |
|---|---|---|---|---|---|
| A runner | 极小（镜像 + Worker/DO） | 单任务 | 按任务 | 低 | **先做** |
| B 整机托管 | 中（Worker/DO + 同步） | 完整产品 | $0.01/活跃小时 | 中（DSH_HOME 耐久性） | **主线** |
| C loop 在 DO | 极大（重写） | 无 shell 才成立 | 低 | 高 | 不做 |
| C′ 执行臂 | 大（新 provider 家族） | 完整 + 可多臂 | host 便宜 | 中高（控制通道） | 规模化时再做 |
| D 纯 Worker | 大（退化实现） | 聊天 | 极低 | — | 不做 |

---

## 5. 组件映射

| DSH 侧 | Cloudflare 侧 | 备注 |
|---|---|---|
| `dsh` 进程（插件树、loop、工具、PTY） | **Container** | 唯一能跑 Node 24 + 子进程的地方 |
| `ctx.webServer`（HTTP + SPA + `/api` + `/plugins`） | DO `getTcpPort().fetch()` 反代 | 保留 Host/Origin；`--trusted-host`/`--public-url` |
| `/api/remote.mux`（WS） | DO → 容器 WS upgrade | 原样返回 port response |
| 认证 | Worker（Access/自有 IdP）+ DO 路由 | DSH 的 cookie 是单用户，不能当身份 |
| 会话日志（JSONL + flock） | 容器盘 + R2 副本；或 `sessionPersistence` 的 DO/R2 后端 | §6 |
| 工作区 / 附件 / spill | 容器盘 + R2（FUSE 可选，别当热盘） | 大对象别过 DO 内存 |
| 模型调用 | **AI Gateway**（Worker 注入 token / BYOK / 统一计费） | 容器里不留 key |
| `web_fetch` / browser-use | Browser Rendering 或容器内 Playwright | 后者重 |
| `ctx.jobs` | 容器内进程（随容器死）+ DO alarm 记录 | 没有跨实例进程表 |
| 长任务/定时 | **Queues** / **Workflows** | 与容器生命周期解耦 |
| 业务库 | D1 或 Hyperdrive→Postgres | 别把会话日志放 D1 |
| 版本可观测 | `version_metadata` + `/version` | warm 实例跑旧代码是常态 |
| 出网策略 | `interceptOutboundHttp/Https/AllOutboundHttp`（128 entry；一个 hostname 占 v4+v6 两条 → 最多 64 个 hostname；单请求体 ≤100 MiB） | 只拦 HTTP/HTTPS；白名单 + 密钥注入 + SSRF 收敛；容器每次 `start()` 要重注册 |

---

## 6. 存储：`$DSH_HOME` 的三种落法（L1/L2/L3）

> 下文原用 S1/S2/S3，已改称 **L1/L2/L3**（layout），避免与现行架构阶段 S2/S3、以及 §10 的排期阶段 P1–P4 混淆；映射见 [`docs/glossary.md`](glossary.md)。

| 落法 | 做法 | 优点 | 缺点 | 建议 |
|---|---|---|---|---|
| **L1 盘 + R2 同步** | 回合结束/定时 rsync 到 R2（manifest + 逐文件 PUT + 水位 + 跳过 node_modules）；启动按需拉回 | 0 改动、增量、可审计 | 同步窗口内丢写；需要"刷盘"触发点 | **B 的第一版** |
| **L2 快照** | `snapshotContainer()` + `start({containerSnapshot})` | 一条 API、整盘、含依赖 | **public beta**、30 天、不存内存/进程/挂载（`/run` 未点名 ❓）；**仅 `durable_object` policy 支持**（`default` 已弃用、不能创建/恢复）；不可变、不可跨镜像、无 list/delete API、beta 期免费、不支持 jurisdiction | 与 L1 并用：L1 是真相，L2 是加速；且是"beta 依赖 beta" |
| **L3 换 `sessionPersistence` 后端** | 会话事件写 DO SQLite / R2；容器只是缓存 | 容器可随时丢 | 要重表达代号/迁移/独占发布/`flock` 租约；实例间仍需单写者 | **规模化后的正解** |

补充：
- **`flock` 是硬约束**：会话目录的租约是内核 flock，R2-FUSE 上没有等价物；所以"L1/L3 二选一"，没有"直接把 home 放对象存储"这条捷径。
- **上限要对齐**：参考实现的坑是"容器能写到 1 GiB 才拒绝、R2 只备份 50 MB"，中间地带"能写、不报错、不备份"。同步器必须显式 `skipped` 并把上限写进产品文案。
- **附件走 R2 直传**（预签名），不要穿 DO（DO 内存 128 MB 级）。
- **web profile 的 SQLite 是 `:memory:`**，所以没有"要持久化的 db 文件"这回事；要同步的是 sessions/storages/attachments/credentials/profiles。

---

## 7. 执行、沙箱、出网

- **关掉 DSH 自己的沙箱层。** 容器就是 VM；`bwrap` 要非特权 user namespace、Landlock 要内核 LSM，在托管 VM 里都不可靠 ❓→预估不可用。策略选 `danger-full-access`，把"能碰什么"交给 ①容器边界 ②出网白名单（仅 HTTP/HTTPS，见下条） ③DSH 的 approval（危险工具仍弹审批）。
- **出网用 `interceptOutboundHttp`**：把模型 host 指到 `WorkerEntrypoint` 注入 AI Gateway token；`enableInternet: false` 时未拦截域名解析会超时，白名单天然生效。这就是 `ExecEgressGateway` 形状。
  - 白名单有硬边：**只有 HTTP/HTTPS 能被 `interceptOutboundHttp/Https` 拦截**，`enableInternet: false` 下 `git+ssh`、裸 TCP、任意端口全断；HTTPS 需镜像 entrypoint 信任 `/etc/cloudflare/certs/cloudflare-containers-ca.crt`（运行时临时 CA，启动时刷新 trust store）；**拦截在容器停止后失效，每次 `start()` 都要重注册**；128 个 entry、一个 hostname 占 v4+v6 两条 → **最多 64 个 hostname**；经 outbound handler 的单请求体上限 **100 MiB**（超了 413，流式不绕过）。
- **PTY 可用**：`exec(..., {pty:true})` 合并 stdout、`resize()` 可调，DSH 的 `terminal` 能直连；但 `exec` 只杀直接子进程，`bash -c` 起的进程树要自己收（文档明确）。
- **控制通道要单独设计**（`run_code`/PTC 类能力）：CF 的 `exec` 没有额外 fd，建议在容器里跑一个小 helper，开一条 TCP 端口当控制面，用 `getTcpPort` 连它；或者接受"控制面复用一条流 + 帧复用 + 通道级流控"。
- **有界输出**：`exec` 的 `output()` 会把全部输出放进 DO 内存；必须并发读 `stdout`/`stderr` 边转边丢，否则复刻 E2B 的内存问题。
- **长任务**：`exec` 无内建超时，但"容器内代码不算活动"——(a) `setInactivityTimeout` 拉到任务上限（≤6 h），(b) 每 60 s alarm 心跳，(c) 产品上仍把"一次工具调用"限制在可恢复的粒度（DSH 的 `jobs` 正好是这个粒度）。
- **子代理是进程内的**（`subagent-*-in-process`），容器内天然成立；不要指望跨容器。

---

## 8. 流式、取消、生命周期

| 主题 | 做法 |
|---|---|
| 流式 | `dsh web` 本身就是 WS 帧，DO 透传即可；A 方案把 `--json` 的 NDJSON 转 SSE（注意 参考实现的老坑：stdout/stderr 各一个 `TextDecoder`） |
| 取消 | DSH 内是 `AbortSignal`；跨"浏览器→DO→容器"只有"断连"和"调一个方法"。DO 暴露 `cancelTurn(sessionId)`，内部 `exec.kill()` 或调 DSH RPC；**不重放** |
| 保活 | turn 期间每 60 s alarm；turn 结束停。alarm 里不做网络 I/O（参考实现的 30 s 激活预算教训） |
| 冷启动 | 接受 1–3 s（容器）+ dsh 启动 ❓；用"服务先起、SPA 先可交互、会话按需加载"掩盖 |
| 驱逐 | 下次请求 `start()` 重建 → 拉回 DSH_HOME → 会话 `open`；内存态（PTY、job、在跑的 turn）**不恢复**，UI 如实显示 |
| 部署 | **按 policy**：`durable_object` 下新镜像只对新实例生效，`default` 会用 rollout 替换运行中实例；`version_metadata` 暴露"warm 实例跑哪版"，滚动窗口容忍方法缺失 |

---

## 9. 成本

常驻一小时（内存 + 盘，不含 CPU/出网）：

| 实例 | vCPU · 内存 · 盘 | $/小时 | $/月常驻 | 适合 |
|---|---|---|---|---|
| lite | 1/16 · 256 MiB · 2 GB | ≈0.0028 | ≈2.0（扣额度 ≈1.74） | 轻聊/单 session |
| **basic** | 1/4 · 1 GiB · 4 GB | **≈0.0100** | **≈7.3（扣额度 ≈7.03）** | **DSH 单用户（起步）** |
| standard-1 | 1/2 · 4 GiB · 8 GB | ≈0.038 | ≈27.8（扣额度 ≈27.48） | 多 session / 大仓库 |
| standard-2 | 1 · 6 GiB · 12 GB | ≈0.057 | ≈41.6（扣额度 ≈41.35） | 重构建 |
| standard-3 | 2 · 8 GiB · 16 GB | ≈0.076 | ≈55.5 | 大仓库 |
| standard-4 | 4 · 12 GiB · 20 GB | ≈0.113 | ≈82.5 | 重构建 / 多 session |

- CPU 另计 **$0.072/vCPU·h**；一次 5 分钟重构建 ≈ $0.0015。计费粒度 10 ms（内存/盘按 provisioned，CPU 按 active usage）。
- Workers Paid 的免费额度 **25 GiB·h / 375 vCPU·min / 200 GB·h** 会把 `basic` 常驻从 ≈$7.3/月压到 **≈$7.03/月**；上表括注即扣额度后的数。
- `durable_object` policy 可自定义 `vcpu`/`memoryMib`/`diskMb`，下限 1/16 vCPU、256 MiB、2 GB——按 DSH 实测内存调，不必整档跳。
- 出网按区域：NA/EU $0.025/GB（含 1 TB/月）；Oceania/Korea/Taiwan $0.05/GB（含 500 GB）；其余 $0.04/GB（含 500 GB）。`npm install` 是主要开销，镜像预装依赖能省。
- 容器另有自己的 Durable Object 计费：一个常驻 DO 约 **328,500 GB-s/月**，仍在 DO 的 400,000 GB-s/月免费额度内，可忽略。
- **按"活跃小时"计价**，不是按用户数：一天用 2 小时 ≈ $0.02/天。真正的成本是"打开页面就不睡"的常驻和冷启动。

---

## 10. 分阶段落地（每阶段带验收）

**P0（1–2 天）镜像 + 一次性任务**
- 做：`node:24-trixie-slim` + `bash git ripgrep` + `npm i -g @deepseek-ai/dsh@<pin>`；Worker+DO 起容器，`exec(["bash","-lc","dsh --profile headless '…' --json"])`。
- 验收：①镜像 < 实例盘 ②`start→/health 200` < 5 s ③含 bash 的 turn 端到端成功 ④NDJSON 逐行到达 ⑤`destroy()` 后无残留。
- 反证：镜像装不下 / dsh 起不来（缺原生件、缺 tmux 等）→ 立刻暴露。

**P1（3–5 天）整机托管 GUI**
- 容器跑 `dsh --profile web`；DO 反代 HTTP + WS；Worker 放身份。**子域路由**。
- 验收：①SPA 与 `/api/remote.mux` 全通 ②一个 turn 的流式连续 ③`destroy()` 后重连能恢复会话列表 ④DO 不出现"6 条出站连接"打满。

**P2（1 周）`$DSH_HOME` 耐久**
- L1（R2 同步 + 按需拉回），可选叠 L2。
- 验收：①写 200 MB 后 `destroy()`，新实例恢复可续 ②超上限显式 `skipped` ③恢复 p95 < 5 s（只拉当前会话）。
- 反证：同步窗口内丢写不可接受 → 提前上 L3（即现行 S2）。

**P3（1 周）出网与密钥**
- `interceptOutboundHttp` 把模型域名指向 WorkerEntrypoint 注入 AI Gateway token；容器 env 只留占位符。
- 验收：①容器内 `env | grep -i key` 无真 key ②10 个 turn 全成功 ③未白名单域名不可达 ④gateway 侧可见请求。

**P4（2–3 周）规模化**
- L3（`sessionPersistence` 后端，即现行 S2）、配额/`MAX_LIVE`、计费对账（`settle-pending` 形状）、Workflows 承接长任务、区域 placement。
- 验收：①容器随时被杀不丢会话 ②并发 50 会话的成本曲线 ③turn 中途驱逐能续跑或明确报错。

**任何 remote provider 的验收清单**（直接抄上游 E2B 重引入条件）：共享文件/进程坐标、策略落地、有界传输保留、控制进度独立、精确闭流、受管取消、断连不重放。

---

## 11. 风险与未核实

**会咬人的**
1. **磁盘临时 + 快照 beta + policy 前提**：B 的唯一单点；快照只在 `durable_object` policy 下可用（`default` 已弃用、不能创建/恢复），且不可变、不可跨镜像、无 list/delete API、靠 30 天 TTL。
2. **`flock` 租约**：决定了 home 不能放对象存储，L3 后端必须自己实现租约。
3. **部署会换 warm 实例（视 policy）**：`default` 已弃用，部署按 rollout（10%→100%，逐实例 SIGTERM 最多等 15 min）替换运行中实例；只有 `durable_object` 才是"应用决定何时换"。镜像版本与 DO 代码短期错配是常态，要 `/version` + 兼容窗口。
4. **"打开页面就不睡"**：WS 保活 = 计费，要有"离开即断"。
5. **容器 root 无约束**：`durable_object` 策略下 `exec` 的 `user` **不降权**（文档明说）→ 只能一租户一容器。
6. **镜像尺寸**：`lite` 2 GB 盘；`npm i -g` 的重量未实测 ❓。
7. **6 条出站连接/请求**：DO 同时反代 WS + 反代 HTTP + 写 R2 + 调模型时容易踩。
8. **插件安装**：用户装插件要 pnpm + 网络 + 可写目录，`$DSH_HOME` 的持久化预算要给够。
9. **出网只认 HTTP/HTTPS**：`enableInternet:false` 下 `git+ssh`/裸 TCP/任意端口全断；HTTPS 要在 entrypoint 装 CA；拦截每次 `start()` 后要重注册（否则静默断网）；白名单只有 64 个 hostname、单请求体 100 MiB。
10. **L2 快照是 beta 依赖**：快照需要 `durable_object` policy（仍是 public beta，且 policy 不可变、换 policy 要重建应用与全部实例），快照本身也是 public beta；两者任一变化 S2 即不可用。

**未核实（别当结论）**
- dsh 在 CF 容器里的启动耗时、内存峰值、镜像体积。
- 容器 VM 内 bwrap/Landlock 是否可用（Firecracker microVM + 独立内核，文档未说明 userns/LSM；本文按"不可用"设计）❓。
- `container.exec` 是否需要镜像内置 `sandbox-shim`（Containers 全部页面无此词，仍是开放问题）❓。
- 快照是否覆盖 `/run`：官方只说"separately mounted filesystems"，没点名 `/run` ❓。
- 快照 GA 日期与 GA 后定价（public beta 期免费）❓。
- DO 长连接（WS）在 dsh 帧量下的实际行为与费用。
- 快照"恢复后再写"的性能（文档只说不可变/需重打，未提 COW 写放大）❓。

---

## 12. 与同类控制面实现的借与不借

| | 参考实现 | DSH |
|---|---|---|
| loop 放 DO | ✅ 可行（workerd 里的小 JS） | ❌ Node 进程 + 插件树 |
| 会话状态放 DO SQLite | ✅ | ⚠️ 要写 `sessionPersistence` 后端；先做文件同步 |
| 容器只当执行面 | ✅ 明确取舍 | ✅ 同款（host 在容器里，但容器仍然"可丢"） |
| R2 备份（manifest+水位+跳依赖+空盘不覆盖） | ✅ | ✅ 直接借给 `$DSH_HOME` |
| alarm 当耐久定时器/保活 | ✅ | ✅ 直接借 |
| 副作用前先落 intent | ✅ | ✅ 借给计费结算与 home 同步 |
| 出网 gateway（密钥不进沙箱） | ✅ | ✅ `interceptOutboundHttp` |
| 30 s/命令、无后台进程表 | ✅（它的取舍） | ❌ DSH 有 PTY/jobs，要 alarm 保活而不是砍功能 |
| 一会话一容器 | ✅ | ⚠️ 建议一用户一容器（省冷启动、多 session） |
| SSE + snapshot 的零连接状态 | ✅ | ⚠️ DSH 是 WS mux，重连要自己保证 |
| 把 Cloudflare Sandbox 当"机器" | ❌ 它自己否决了 | ❌ 同结论 |

**一句话**：参考实现 给的是**控制面的形状**（DO 单写者 + alarm + 出网代理 + R2 备份 + intent 记账），DSH 给的是**身体**（Node 进程 + 真实子进程/PTY + 插件树）。把身体装进 Container，把形状借过来，就是 DSH on Cloudflare 的正解。
