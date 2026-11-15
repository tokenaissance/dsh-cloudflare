# 把 DSH 拆开再装回去：模块切分、耦合判定，以及 Cloudflare 版的目标架构

> 前一篇 `dsh-cloudflare.md` 的结论是"DSH 的身体只能放容器里"。这一篇回答更难的问题：**DSH 自己的架构能不能拆成互不耦合的几块，让其中大部分离开容器、住进 Worker/DO，只把真正需要 OS 的那块留在 Container？**
> 方法：以 **profile/bundle 的实际装配行为**为准（`packages/bundle/*/cordis.patch.yml`），把每一行插件按"是否直接触碰 OS"分类，再用 package.json 的 workspace 依赖算闭包。全部是静态阅读，没有构建、没有部署。
> 源码基线：`deepseek-harness@0.2.2-alpha.2`，git `5bda6f45`。记号同前：✅ 直证 ｜ 📄 自述 ｜ ⚠️ 推断 ｜ ❓ 未核实。

---

## 0. 结论

1. **DSH 的架构本来就是"可拆"的，而且已经拆过一次。** 一个 web 形态的 dsh 是 **192 行插件的组合**（base 97 + web-app 95）：**host 侧 131 行（95 行纯 JS / 36 行平台绑定）**，client 侧 61 行本来就跑在浏览器里（直接进静态资产，与 Cloudflare 无关）。也就是说 **host 侧 72.5% 的行根本不认识操作系统。**

agent loop 的依赖闭包是 5 个包、0 个平台绑定；session 9/0、tools 5/0、llm 8/0、api-gateway 7/0。**内核与操作系统之间只隔着一层 provider。**
2. **那 36 行几乎全是 provider 或宿主载体**：fs/subprocess/sandbox/pwsh-sandbox/fs-sandbox/tool-fs-search（执行面）、session-persistence-jsonl/storage-json/session-query-sqlite/attachment-local/spill-local（持久面）、settings/credentials/config-editor/plugin-manager/hmr/plugin-inventory（配置面）、api-gateway（1 个文件用 `ws`）、typert-loader（1 个文件读编译产物）。**没有一行是"逻辑本身离不开磁盘"的。**
3. 所以可以按 DSH 自己的插件模型，把 Cloudflare 写成它的**第三个执行世界**（第一个 local，第二个 SSH；E2B 那套被删了，删的理由正好是这次的验收清单）：
   - **控制面（DO）**：session + agent-loop + tools + llm + system-prompt + compaction + approval + gateway 分发；
   - **执行面（Container）**：一个 ExecArm helper，暴露 fs/spawn/pty/sandbox；
   - **静态面（Assets/R2）**：SPA、client 插件包、skills、附件、spill；
   - **一条协议**：Kernel ⇄ ExecArm，形状照 `packages/ssh/*`，传输换成 DO→容器 HTTP/WS。
4. **但"能做"不等于"该做"。** 全拆（S3）需要 ~4–6k 行新代码 + 一条静态打包管线，并且永久放弃"运行时装插件"。**甜点在 S2**：只把**会话日志/附件/设置/凭据**搬出容器（写一个 `sessionPersistence` + 几个 provider），容器继续跑完整的 dsh。这一步约 1–1.5 人月，换来：容器可以随时被杀、历史不用唤醒容器就能读、为 S3 铺好路。
5. 我给的路线是 **S1（整机托管，现在）→ S2（日志出容器，甜点）→ S3（内核进 DO，按数据决定）**，并写清 S3 的两个决策门（exec 占墙钟比例、无 exec 会话占比）。**不建议**一上来做 S3。

---

## 1. 怎么切的：以装配行为为准

`dsh` 的最终组成由 profile 决定，而 profile = 有序的 bundle patch 叠加（`packages/bundle/base` → 模式 bundle → 用户 patch）✅。所以"模块"不是目录，是**某一行插件**。base 97 行 + web-app 95 行（两者零重叠）就是"一个 web 形态 dsh"的全部组成；其中 web-app 的 95 行里有 61 行是 **client 侧**（浏览器插件包，由 host 静态提供，不进宿主运行时）。

分类口径（每个包扫 `src/**`）：
- **平台绑定** = 直接 import `node:fs`/`node:fs/promises`/`node:child_process`/`node:sqlite`/`node:worker_threads`/`node:net`/`node:http`，或依赖 `node-pty`/`koffi`/`@vscode/ripgrep`/`node-addon-system`/`chokidar`；
- **纯 JS** = 以上皆无（仍可用 `path`/`crypto`/`stream`/`zlib`/`async_hooks`/`Buffer`，这些 workerd 都有）。

结果：

| 集合 | 行数 | 纯 JS | 平台绑定 |
|---|---|---|---|
| `dsh-base`（host 内核，每个 profile 的第一层） | 97 | **72** | 25 |
| `dsh-web-app` 的 host 侧（传输、工作区、控制器） | 34 | 23 | 11 |
| `dsh-web-app` 的 client 侧（浏览器，不进宿主） | 61 | 57 | 4 |
| **合计** | **192** | **152** | **40** |

**host 侧 131 行里 95 行（72.5%）是纯 JS**；平台绑定的 36 行里，25 行在 base、11 行在 web-app。

依赖闭包（沿 workspace 依赖向下，统计"触达的平台绑定包"）：

| 起点 | 可达包 | 平台绑定 |
|---|---|---|
| `dsh-agent-loop` | 5 | **0** |
| `dsh-session` | 9 | **0** |
| `dsh-tools` | 5 | **0** |
| `dsh-llm` | 8 | **0** |
| `dsh-api-gateway`（分发半） | 7 | **0** |
| `dsh-session-persistence-jsonl` | 18 | 2（自己 + flock addon） |
| `dsh-web-app`（整棵树） | 160 | 27 |

对内核闭包（17 个包：agent-loop/session/tools/llm/api-gateway/system-prompt/typert/cordis/…）做一次"workerd 风险 API"扫描，只命中两处：

| 命中 | 位置 | 性质 | 处理 |
|---|---|---|---|
| `createRequire(import.meta.url)('../package.json')` | `packages/llm/llm/src/attribution.ts:10` | 读自身版本号 | 构建期注入常量，1 行 |
| `new Function('return ' + callback)` | `vendor/schemastery/src/index.ts:276` | 只在 schema 的 `callback` 形态触发 | 内核 profile 不用该形态 |

也就是说：**内核在 workerd 上是"跑得起来"的，差的是外围。**

---

## 2. 那 25 行平台绑定，逐条处置

| 行 | 包 | 绑定 | 处置 | 工作量 |
|---|---|---|---|---|
| session-persistence-jsonl | `dsh-session-persistence-jsonl` | fs + flock + worker_threads | **换后端**：DO SQLite 事件表（`sessions` / `events(session_id, seq, …)`），租约由 DO 单写者天然提供 | 中（~500 行 + 迁移语义） |
| storage-json | `dsh-storage-json` | fs | **换后端**：DO storage KV | 小 |
| session-query-sqlite | `dsh-session-query-sqlite` | fs + `node:sqlite` | **换后端**：DO SQLite 查询（同一个库） | 小 |
| attachment-local | `dsh-attachment-local` | fs | **换后端**：R2 + 预签名直传 | 小 |
| spill-local | `dsh-spill-local` | fs | **换后端**：R2 对象 | 小 |
| credentials-local | `dsh-credentials-local` | fs | **换后端**：Secrets/KV（或 Worker 注入） | 小 |
| settings | `dsh-settings` | fs | **换后端**：DO KV | 小 |
| config-editor | `dsh-config-editor` | fs（改 profile patch） | **v1 剔除**（内核 profile 不可编辑） | — |
| plugin-manager / tool-plugin-manager | `dsh-plugin-manager` | fs + pnpm | **v1 剔除**：运行时装插件与静态打包互斥 | — |
| plugin-package-inventory | 同名 | fs | v1 剔除 | — |
| hmr | `dsh-hmr` | fs watch | v1 剔除（没有本地模块可热更） | — |
| typert-loader | `dsh-typert-loader` | 读编译产物 | **静态化**：把生成的 descriptor 打进 bundle | 小 |
| api-gateway | `dsh-api-gateway` | `ws`（1 个文件） | **换载体**：`stream-server.ts` 改成 DO 的 `WebSocketPair`，帧协议不变 | 中（~300 行，协议已有） |
| llm-pi-ai | `dsh-llm-pi-ai` | fs（读模型目录） | v1 剔除，走 deepseek 适配器 | — |
| deepseek-account-platform | 同名 | net（OAuth 回调） | 换 Worker 路由 | 小 |
| otel | `dsh-otel` | net | v1 剔除或换 HTTP exporter | 小 |
| subprocess-local | `dsh-subprocess-local` | spawn + pty + FFI | **换 provider**：ExecArm | 大 |
| sandbox-local | `dsh-sandbox-local` | spawn + addon | **换 provider**：VM 即沙箱，返回 no-op + enforcement 事实 | 小 |
| pwsh-sandbox / fs-sandbox | 同名 | fs | 随执行面走 | 小 |
| tool-fs-search | `dsh-tool-fs-search` | ripgrep 子进程 | **走 ExecArm**（容器里跑 rg） | 小 |
| agent-instructions | `dsh-agent-instructions` | 读 AGENTS.md | 读 ExecArm 的 fs，或 R2 镜像 | 小 |
| skill-filesystem | `dsh-skill-filesystem` | fs | 读 R2/Assets | 小 |
| subagent | `dsh-subagent` | `out-of-process.ts` 1 个文件 | 剔除该后端（in-process 两个后端是纯 JS） | — |
| fs-sandbox | 同上 | fs | 随执行面 | — |

web-app host 侧那 11 行（另有 4 个 client 行被脚本误判为绑定，略）：

| 行 | 处置 |
|---|---|
| `host-webserver` | **换载体**：DO 的 `fetch` + 一个实现 `register/readResource/renderIndex` 子集的壳 |
| `web-app`（web-startup / web-runtime） | 剔除（端口/开浏览器/TLS 都是容器语义） |
| `client-modules` | **静态化**：`/plugins/*` 从 Assets 出 |
| `client-hmr` | 剔除 |
| `client-connection` | 身份/信任前移到 Worker |
| `workspace` / `workspace-changes` / `file-reference-local` / `api-session-controller` | 工作区记录进 DO，文件操作走 ExecArm 或 R2 |
| `host-open-in-app` / `host-directory-picker-auto` / `client-product-analytics` / `host-product-telemetry-otel` | 剔除 |
| `office-to-pdf` | v1 剔除 |

---

## 3. 三个真正的硬阻塞（不是包，是机制）

1. **插件树是运行时数据，不是编译期常量。** Cordis 的 Loader 按 `name` 动态 import 包，profile 目录在磁盘上，`dsh plugin` 用 pnpm 改它 ✅。workerd 里没有动态 import 任意包、没有 pnpm、没有可写包目录。→ 必须**静态打包**：构建期把 patch 的 97 行展开成 `import * as M from '…'; ctx.plugin(M, config)` 的入口文件。
   **好消息**：上游已经做过同类事——`packages/experimental/webworker-packer` 把整棵树打进一个 VFS 镜像 + CJS wrapper loader，`webworker-runtime` 在 Web Worker 里跑起来并部署到 Cloudflare Pages 📄。内核走同一套打包思路是可行的，只是目标从"浏览器 Worker"换成"workerd"。
2. **配置里的 `!!js` 是运行时求值。** base patch 用它写条件行（`disabled: !!js "!ctx.get('profileContext')"`），`vendor/loader/src/config/utils.ts` 在装载时把它求值成值——而 Workers **禁止 `eval`/`new Function`** ✅。→ 构建期预求值（这些表达式在构建时都是常量）。
3. **`ws` 服务器与 `node:http` 监听。** gateway 的 `stream-server.ts` 直接用 `ws`，webserver 直接用 `node:http`。→ 换载体，不换协议：DO 的 `WebSocketPair` + `fetch` 已经能承接同一套帧，而且 gateway 的内核本来就有"in-process carrier"这一抽象 ✅，加第三个 carrier 是设计内的扩展。

---

## 4. 目标架构：三面一协议

![目标架构 / 切分 / 路线](dsh-cloudflare.arch.png)

*可编辑源：<https://app.excalidraw.com/s/9Zq6XgRe98z/48CDWwW7yTR>*

```
Browser ──HTTPS/WS──> Worker
                        │  ① 身份（Access/自有 IdP） ② /api 信封 ③ /api/remote.mux 升级
                        │  ④ 静态：SPA、/plugins/*、skills（Assets）
                        ▼  stub.fetch(request)
                 DO Kernel（每 workspace 一个）
                   ├─ 72 行纯 JS：session / agent-loop / tools / llm / system-prompt /
                   │               compaction / approval / goal / plan / commands / web / mcp
                   ├─ sessionPersistence → DO SQLite（事件表 + 头）
                   ├─ storage / settings / credentials → DO KV / Worker Secrets
                   ├─ attachments / spill → R2
                   ├─ 执行 seam（fs/subprocess/terminals/sandbox/jobs/lsp）──┐
                   └─ alarm：驱逐恢复、租约、超时、长工具保活                  │
                                                                          │ ② fetch/WS
                 DO ExecArm（每 user 一个）◄────────────────────────────────┘
                   └─ Container：ExecArm helper（Node 进程）
                        /workspace（临时盘）  fs.*  proc.spawn  pty.*  sandbox.confine
```

**为什么 Kernel 与 ExecArm 是两个 DO**：容器 1:1 挂在"持有它的那个 DO"上；一个用户的多个会话共享一个容器更划算，而会话的写者是 Kernel。拆成两个对象也把"计费/配额/驱逐"分开：Kernel 常驻（便宜），ExecArm 可睡。

**ExecArm 协议**（照 `packages/ssh/*` 的职责划分，替换传输）：

| 方法组 | 语义 | 关键约束（来自 E2B 的墓志铭） |
|---|---|---|
| `fs.stat/lstat/read/streamText/listDir/write/edit/patch/delete/move/watch` | 与 `ctx.fs` 一一对应 | 路径在 helper 侧归一化；`streamText` 必须有界 |
| `proc.spawn(spec) → {id, stdout, stderr, pty?}` | 与 `ctx.subprocess.spawn` 对应 | 输出**边读边转**，不落全量缓冲 |
| `proc.kill(id, sig)` / `proc.wait(id)` | 取消按 id | 断连不重放；不宣称"已清理"除非观察到 |
| `pty.open/resize/write/close` | 与 `ctx.terminals` 对应 | 单写者、精确闭流 |
| `sandbox.confine(argv, policy)` | 平台就是 VM，返回 `danger-full-access` + enforcement 事实 | 不假装有 bwrap |
| 控制通道 | 独立 WS，帧带 channel id | 必须与程序 stdout 分离（E2B 死因） |

**数据布局**（DO SQLite + R2）：

| 数据 | 位置 | 键 |
|---|---|---|
| 会话头 + 事件 | DO SQLite | `sessions(id)` / `events(session_id, seq)`，事件 JSON 原样存 |
| 投影缓存 | DO SQLite 或 R2 | 派生，可重建 |
| 设置/工作区记录 | DO KV | `settings/*`、`workspaces/*` |
| 凭据 | Worker Secrets | 不进容器 |
| 附件 / spill / skills | R2 | `att/<sha>`、`spill/<sid>/…` |
| 工作区文件 | 容器盘（临时） | 需要跨实例就由 ExecArm 在睡眠前推 R2 |

---

## 5. 新的 profile：`workerd`

不改 DSH 的插件模型，只加一个 bundle（`packages/bundle/workerd/cordis.patch.yml`）与一个构建目标：

```yaml
# 示意：不是逐行完整，只标出三类动作
- insert:
    # ── 内核：原样保留（72 行里的绝大多数） ──
    - id: agent-loop
      name: '@deepseek-ai/dsh-agent-loop'
    - id: tools
      name: '@deepseek-ai/dsh-tools'
    # …
    # ── 换 provider ──
    - id: session-persistence
      name: '@deepseek-ai/dsh-session-persistence-do'   # 新
    - id: subprocess
      name: '@deepseek-ai/dsh-subprocess-execarm'        # 新
    # …
    # ── 宿主载体换形 ──
    - id: webserver
      name: '@deepseek-ai/dsh-host-do-carrier'           # 新
    # ── 剔除（v1 不支持运行时装插件、HMR、LSP、browser-use、office 转换） ──
    - id: plugin-manager
      disabled: true
```

构建期还要做三件事（一个 `dsh-workerd-pack` 脚本）：
1. 预求值 patch 里的 `!!js`，生成静态行表；
2. 把行表展开成入口文件（`import` + `ctx.plugin`），并裁掉 disabled 行；
3. 把 `typert-loader` 的编译产物、`/plugins/*` 的客户端包、SPA、skills 打成 Assets。

---

## 6. 工作分解与工期

| 工作 | 行数估计 | 人周 |
|---|---|---|
| ExecArm helper（容器内 Node 进程）+ `subprocess-execarm` / `fs-execarm` / `terminals-execarm` / `sandbox-execarm` / `jobs-execarm` | 1500–2500 | 4–6 |
| `session-persistence-do`（事件表、代号、校验、租约、迁移） | 400–600 | 2–3 |
| `storage-do` / `settings-do` / `credentials-kv` | 300 | 1 |
| `attachment-r2` / `spill-r2` / `skill-r2` | 300 | 1 |
| DO 载体（fetch + WS 承载 + index 注入静态化）+ `stream-server` 换 `WebSocketPair` | 600–800 | 2–3 |
| 静态打包（`!!js` 预求值、行表 codegen、Assets 管线） | 500–800 | 2–3 |
| 修补（`llm` 版本注入、`typert-loader` 静态化、`modules` 静态化、`agent-instructions` 走 ExecArm） | 300 | 1 |
| 测试 + 迁移 + 上游跟随 | — | 2–4 |

**合计 ~4–6k 行、15–22 人周（2 人 8–11 周）**，另加持续跟随上游的成本（fork 会分叉）。

---

## 7. 决策门：什么时候值得做

**Gate 0（做之前先量）——已量（166 个真实会话，2026-11）**，证据与复现见 [`gate0-measurements.md`](./gate0-measurements.md)：

| 要量的数 | 实测 | 判据 | 命中 |
|---|---|---|---|
| 工具执行占会话墙钟的比例 | **54.9%**（161 会话严格口径 53.0%） | >60% → 不做 S3 | ✗ |
| "整个会话一次工具都没有"的比例 | **0 / 166（0%）** | >50% → S3 有正收益 | ✗ |
| 每会话首次工具调用延迟 | p50 **1584 ms** ／ p90 **2339 ms** | 无阈值（容忍度） | — |

判据（我的建议值，保留原文）：
- 若 **exec 占比 > 60%** → 容器本来就在跑，内核进 DO 省的只是闲置费，**不做 S3**；
- 若 **无 exec 会话 > 50%** 或 **exec 占比 < 30%** → S3 有正收益。

**结论：两条判据都没命中，实测落在 30%–60% 的中间区间。** 无工具会话根本不存在（S3 最诱人的"零容器会话"无样本），轻会话（占比 <30% 的 100 个）只占墙钟 22.7%，而重会话（>60% 的 32 个）占墙钟 52.4%、且 >10 min 的会话工具占比升到 62.3%。因此 **S3 不优先、不排期，S2 按原计划做**（D3 不变）；S3 的触发条件改为"按目标用户群重测命中判据"或"Gate 1 显示容器驱逐/首屏是主因"。注意测量样本是本机工程向会话，不代表消费级聊天——引用前先读该文档 §7 的局限性。

**Gate 1（S2 之后）**：切到"日志在 DO、容器可丢"后，观察 4 周：
- 容器重启率与恢复耗时；
- 因容器被驱逐而失败的用户可见错误数；
- 若 S2 已经把 90% 的痛点解决，S3 的边际收益只剩"省容器钱"和"首屏更快"。

---

## 8. 路线

| 阶段 | 做什么 | 得到什么 | 放弃什么 |
|---|---|---|---|
| **S1**（现在） | 整机托管：容器跑 `dsh --profile web`，DO 反代 | 一周内可用；0 改动 | 容器盘临时；日志靠 R2 同步 |
| **S2**（推荐先做） | 只换持久面：`sessionPersistence` → DO SQLite；附件/spill → R2；settings/credentials → KV/Secrets | 容器随时可丢；**历史/标题/搜索不用唤醒容器**；S3 的地基 | 每次 append 多一跳 RPC（每 turn 数十次，可接受） |
| **S3**（看 Gate 1） | 内核进 DO：静态打包 + 执行面 ExecArm + 宿主载体 | 无 exec 的会话零容器；首屏即时；按会话计费 | 运行时装插件、HMR、LSP/browser-use/office（v1 外） |

**S2 为什么是甜点**：它只动四个 provider（都不在关键路径的 CPU 上），却能拿到"容器可丢 + 历史免唤醒"两个最痛的能力，而且**无论后面做不做 S3 都不浪费**——S3 的持久层就是它。

---

## 9. 风险

1. **上游分叉**：S3 需要动 `webserver`/`api-gateway`/`modules` 的载体层，这些是上游高频改动区；每季度 rebase 的代价要计入。
2. **E2B 的坑会重演**：ExecArm 的控制通道、有界输出、断连不重放——任何一条偷懒都会在长会话里爆。
3. **PTY/LSP/browser-use 的远程化**：`ctx.terminals` 好办（`exec(pty:true)` 现成），LSP 与 browser-use 在 v1 只能放弃，这是产品能力损失。
4. **DO 预算**：30 s CPU/请求（可调 5 min）、128 MB 内存、每请求 6 条出站连接。上下文压缩是唯一可能撞 CPU 的地方。
5. **"静态化"违背产品直觉**：一旦不能运行时装插件，插件市场这类功能就得换设计（构建期安装/签名包）。
6. **双真相**：S2 阶段容器仍写本地 JSONL 缓存 + DO 是唯一真相，要明确"谁是权威"，别出现两份可写日志。

---

## 10. 一句话

**DSH host 侧 72.5% 是不认识操作系统的插件；剩下 27.5% 是 provider 和宿主载体，而且每一行都能在 seam 上被替换掉。** 所以"用 DSH 的架构进 Cloudflare"不是重写，是**再加一个 bundle**——把 Cloudflare 写成它的第三个执行世界。只是这一步应该拆成两级走：**先让日志离开容器（S2，约 1–1.5 人月），再决定要不要让内核也离开（S3，约 15–22 人周）**。
