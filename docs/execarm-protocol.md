# ExecArm 协议：Kernel（DO）⇄ 执行臂（Container）

**状态**：设计稿，未实现（本仓库只有文档）；不含部署步骤与凭据。
**基线**：DSH 文档基线 `0.2.2-alpha.2` @ `5bda6f45`；源码引用按本地 checkout `0.2.2-rc.3` @ `39163dd3`（`/home/dell/src/deepseek-harness`）核对，未逐行比对两版，行号以 rc.3 为准。Cloudflare 事实取自本仓库 `docs/dsh-cloudflare.md`（2026-11 官方文档）。
**记号**：✅ 直证 ｜ 📄 自述 ｜ ⚠️ 推断 ｜ ❓ 未核实。

> **这是什么**：ExecArm 是 **S3 执行面**的一个组件——跑在 Cloudflare Container 里的 Node helper，持有真实的 `fs` / 进程 / PTY 能力，供 Durable Object 里的 kernel 远程调用。它不是现成开源项目，是本设计稿定义的名字与协议。
>
> **为什么需要**：`container.exec` 只给 stdin/stdout/stderr 三条流、没有额外 fd；`output()` 会把输出全量放进 DO 内存；DSH 的 PTC/`run_code` 需要独立于程序 stdout 的控制通道（E2B provider 被上游删掉的原因）。所以把"执行"做成一个自带两条 WS 的 helper，而不是塞进 `exec` 的标准流。
>
> **现在在哪**：设计稿，未实现；S3 按 Gate 0 结论**不排期**。S2 里没有 ExecArm——容器里跑的是完整 `dsh --profile web`；这份协议只在 S3 成立时启用。协议细节从 §1 开始。

## 目录

- [0. 摘要](#0-摘要)
- [0.5 与 LayerFS worker 的异同](#05-与-layerfs-worker-的异同)
- [1. 目标与范围](#1-目标与范围)
- [2. 传输与会话](#2-传输与会话)
- [3. 帧格式](#3-帧格式)
- [4. 方法表](#4-方法表)
- [5. 语义](#5-语义)
- [6. 错误模型、版本协商、能力发现](#6-错误模型版本协商能力发现)
- [7. 安全与隔离](#7-安全与隔离)
- [8. 验收清单与可测项](#8-验收清单与可测项)
- [9. 未决问题与 v1 取舍](#9-未决问题与-v1-取舍)

## 0. 摘要

ExecArm 是容器里的一个 Node helper：用容器本机的 trusted local providers 执行文件与进程操作（与 SSH helper 同构），结果经**与程序 stdio 完全分离**的两条 WS 回到 DO——控制 WS（JSON-RPC）与数据 WS（带通道与信用窗口的二进制帧）。五个关键决定：

1. **控制通道独立**：不借用 `container.exec` 的 stdout/stderr；`exec` 只用于启动 helper ✅→⚠️。这正是 E2B 被删的第一死因（PTC 需要独立于程序标准流的双向控制）✅。
2. **程序流全走同一条数据 WS 的逻辑通道**，每通道独立信用窗口；暂停 stdout 不阻塞 stderr、PTY 输入或 fd 7 控制流（DO 每请求仅 6 条出站连接 ✅，不能一流一连接）。
3. **不缓冲全量**：pipe 靠信用窗口把背压传到子进程的 OS 管道；collect 只留有界尾部 + 容器内 spill，按偏移读（对应 `SubprocessOutputReader`）✅。
4. **取消是显式 RPC**（`cancel{id}` → helper 对受管进程组 TERM→KILL）；**断连不重放**，未观察到的一律 `OUTCOME_UNKNOWN`。
5. **句柄不跨实例**：helper/容器重启后旧 id 全作废，Kernel 从不持久化 ExecArm 句柄。

## 0.5 与 LayerFS worker 的异同

ExecArm 和本机 LayerFS 的 worker 定位很像：都是"控制面持有状态、执行面是一台带文件与进程能力的远程臂"。但两者解决的不是同一个问题，不能互相替代。

| | LayerFS worker | ExecArm |
|---|---|---|
| 控制面 | `layerfs` host + Store：版本、分支、提交 | DO 里的 kernel：会话事件、审批、模型 |
| 执行面 | 容器里的 daemon：FUSE 挂载 workspace、`workspace exec`、文件 RPC | 容器里的 Node helper：`fs.*` / `proc.*` / `pty.*` |
| 文件视图 | 挂载的是**某个 branch 的版本树**，可 commit 回写 | 容器的临时盘，要持久化得自己备份 |
| 传输 | host ↔ worker 的请求/响应 RPC | 控制 WS（JSON-RPC）+ 数据 WS（二进制帧、信用窗口） |
| 生命周期 | workspace 挂载期间隔离 | 随容器起停，句柄不跨实例 |

三个关键差异：

1. **版本化**：LayerFS worker 背后是 Store（提交、分支、diff、历史），它同时是执行面和版本数据库；ExecArm 只是执行面，没有任何版本概念。
2. **流控形状**：LayerFS 的 exec 是一条命令 + 三路输出的请求/响应；ExecArm 要的是控制通道与程序流分离、逐通道背压、PTY 双向——E2B 死在这里，LayerFS worker 没有解决也不需要解决。
3. **信任边界**：LayerFS worker 跑在用户自己的机器/容器里、Store 在 host；ExecArm 的容器是租户容器、控制面在公网另一侧的 DO，鉴权、帧限额、断连语义都要重做。

可借鉴之处：ExecArm 的文件/进程 API 可以沿用 LayerFS worker 的分层（文件操作、进程、终端分组），但要补流式/PTY/背压/不重放；反过来，LayerFS 的"workspace = branch 挂载 + commit"可以当 S2/S3 工作区版本化的候选后端（代价是引入 daemon 与 Store 的落点）。

**结论**：ExecArm ≈ LayerFS worker 去掉版本化、加上流控与公网信任模型的变体；不能直接拿 LayerFS worker 当 ExecArm 用，但分层与 workspace 语义值得抄。

**图**：[S3 架构图](s3-arch.png)（源 [`diagrams/s3-arch.elements.json`](../diagrams/s3-arch.elements.json)）｜[S3 时序图](s3-seq.png)（源 [`diagrams/s3-seq.elements.json`](../diagrams/s3-seq.elements.json)）。

## 1. 目标与范围

**ExecArm** = 容器内一个 Node 进程，持有 fd、进程组、PTY、文件身份与流缓冲，对外只暴露本文协议；它没有模型、审批、凭据、会话。**Kernel** = DO 里的 DSH 控制面（session/agent-loop/tools/llm/approval），通过 `fs-execarm`/`subprocess-execarm`/`sandbox-execarm` 三个 provider 指向 ExecArm。`ctx.terminals` 不是远程 seam：注册表在 Kernel，`terminal-bash` 后端只调 `ctx.subprocess.spawnTerminal` ✅（`packages/terminal/terminal-bash/src/index.ts:193-211`）。**一租户一容器**：`durable_object` 策略下 `exec` 的 `user` 不降权 ✅（`docs/dsh-cloudflare.md` §11.5），容器边界即租户边界。不做：给模型通用 shell、模拟 host 路径（`processPathFromHostPath()` 为 `undefined` ✅）、在容器里假装 bwrap/Landlock、v1 的 LSP/browser-use。

### 1.1 状态所有权

| 状态 | 所有者 | 生命周期 | 跨 helper 重启 |
|---|---|---|---|
| 会话事件、模型、审批、工具语义、job 记录、输出游标 | Kernel/DO | DO + 持久层 | ✅（S2/S3） |
| 每次调用的策略解析（mode/root/roots） | Kernel 解析，随请求下发 | 单次调用 | — |
| fd、进程组、PTY master、流缓冲、collect 尾部、spill、watch | ExecArm helper | helper 实例 | ❌ |
| 路径规范化、`FsTarget` 身份 | ExecArm helper | 一次 resolve 到文件变更 | ❌ |
| 工作区文件、依赖、page cache | Container VM | 实例（盘临时 ✅） | 仅快照（beta ✅） |

原则：Kernel 不持久化任何 ExecArm 句柄；句柄只在 epoch 内有效。容器盘临时、实例随时被停（SIGTERM 最多 15 min 再 SIGKILL ✅），所以"实例消失"必须是可观察的正常结果，而不是静默错误。耐久性（home、附件、spill 归档）不属于本协议。

### 1.2 与 `packages/ssh/*` 的关系

职责划分照抄、传输替换：`ssh` → §2（认证换每实例 token，流换 WS 通道）；`fs-ssh` → `fs-execarm`（方法名/参数/错误码尽量同名，✅ `packages/ssh/fs-ssh/src/index.ts:22-113`）；`subprocess-ssh` → `subprocess-execarm`（两阶段生命周期改为"先开通道、再单次 spawn"，§4.2）；`sandbox-ssh` → `sandbox-execarm`（策略仍交给远端本地 provider，v1 只能 fail-closed）；`ssh-helper-runtime` → 镜像内的 helper（不需要 pkg/SEA）。

## 2. 传输与会话

### 2.1 为什么必须两条通道

上游删除 E2B 的三条理由逐条对应本设计的硬要求 ✅（`.agents/notes/implemented/simplification/2026-09-11-remove-e2b-providers.md:11-13`）：(1) PTC 需要"独立于程序 stdin/stdout/stderr 的双向控制流量"→ 控制 RPC 不得复用程序流；(2) SDK 在消费者背压时仍完整保留 stdout/stderr → 保留必须有界（§3.4、§5.3）；(3) 通道关闭、启动发布、命令身份、取消、断连清理都是传输语义 → 每项显式定义（§4、§5）。

### 2.2 选型

| 方案 | 结论 | 理由 |
|---|---|---|
| `container.exec` 的 stdio 当传输 | ❌ | 只有三条标准流 ✅；`output()` 全量进 DO 内存 ✅；无法给程序加 fd ✅；exec 只杀直接子进程 ✅ |
| 每程序流一条 WS | ❌ | DO 每请求 6 条出站连接 ✅；`stdout+stderr+stdin+fd7+fs` 立刻打满 |
| HTTP 分块/长轮询 | ❌ | 需双向低延迟与背压；WS 有帧边界，`getTcpPort().fetch()` 保留 upgrade ✅ |
| **一个端口 + 控制 WS + 数据 WS** | ✅ 采用 | 固定 2 条出站连接；控制/数据物理分离；程序流在数据 WS 内复用 |

`container.exec` 的用途收缩为**启动 helper**（镜像 entrypoint 或一次 exec ❓ Q3）。helper 自己 spawn 所有程序，因此不受 exec 三流限制，也不经过 `output()`。常驻只占 2 条出站连接，留给 R2/网关 ≤4 条；Kernel 的模型调用在另一个 DO，不占本对象额度。❓ Q2：已建立 WS 是否持续占"每请求"额度官方未明确，按 2 条设计对两种情况都安全。

### 2.3 启动与握手

DO 用 `getTcpPort(8787).fetch()` 升级 `/v1/control` 与 `/v1/data` 两条路径（共 2 条连接），握手要点：

1. **端口/绑定**：同一端口 `8787` 的两个 upgrade 路径；helper 绑 `127.0.0.1`，仅经 DO 的 port proxy 可达 ⚠️（proxy 若从 netns 外连入需 `0.0.0.0`，Q1）。
2. **token**：DO 每次 `start()` 生成 32 字节随机 token 放 `env`，两次 upgrade 都带 `Authorization: Bearer`；helper 常数时间比较，拒绝即 401。token 不进 URL/镜像/日志。
3. **hello/welcome**：`hello.protocol={major,minor}`；major 不等拒绝（§6.2）。`welcome` 带 `instanceId`（每次 helper 启动随机）、helper/Node 版本、`limits`、`features`、`enforcement` 事实。
4. **数据 WS 绑定**：welcome 下发随机 `armSession`，数据 WS 的 hello 必须带上，否则 `UNAUTHENTICATED`——防同容器内另一进程误连。

### 2.4 租约、重连、不重放

- 控制 WS 即租约：DO 每 10 s `ping`；helper 的 `leaseMs=60 s` 未收到即认为 Kernel 失联。
- 失联后 helper 等 `orphanGraceMs=30 s` 允许同一 `armSession` 快速重连；超时则对所有受管进程组 TERM（`graceMs`）→KILL、关闭全部数据通道、释放 watch，然后继续等下一次连接（容器不退出，避免 DO 复用时重新冷启动 1–3 s ✅）。
- **重连只允许"观察 + 清理"**：可调 `proc.list` 看存活 id，但 v1 不重新附着流/PTY；Kernel 已把旧句柄标 unknown，对幸存者补 `proc.kill`。不跨连接续 offset。
- **断连不重放**：请求发出后连接断开，它可能已执行；Kernel 只能报 `CONNECTION_LOST`，mutation/launch 附 `OUTCOME_UNKNOWN`，不得自动重发（"a connection loss cannot justify replaying a possibly executed program or claiming unobserved cleanup succeeded" ✅）。

## 3. 帧格式

### 3.1 控制 WS（文本帧，JSON）

严格校验，未知字段拒绝（照 helper 的 `.strict()` 惯例 ✅）：

```json
{"type":"request","id":"<uuid>","method":"fs.stat","params":{},"deadlineMs":30000,"wait":false}
{"type":"result","id":"<uuid>","value":{}}
{"type":"error","id":"<uuid>","error":{"code":"FS_STALE_VERSION","message":"…","retryable":false,"detail":{}}}
{"type":"cancel","id":"<uuid>"}
{"type":"notify","method":"watch/changed","params":{"watchId":"…","error":null}}
{"type":"ping"} / {"type":"pong"}
```

`id` 连接内唯一，**同时是幂等键**（§5.1）。`deadlineMs` 只约束"这次观察"，不约束远端执行；`wait:true` 用于 `proc.done`/`proc.wait`/`pty.close` 这类允许超出管理期限的观察（照 SSH ✅ `docs/subsystems/ssh.md:23`）。通知只允许白名单方法，不承载程序字节。

### 3.2 数据 WS（二进制帧）

```
偏移 0: u32 length | 4: u8 ver=1 | 5: u8 type | 6: u16 flags | 8: u32 channel | 12: u64 seq | 20: payload
length = 20 + payload；payload ≤ 64 KiB
```

| type | 语义 |
|---|---|
| 1 `OPEN` | 通道建立；payload=JSON `{kind:"stdin"\|"stdout"\|"stderr"\|"control"\|"terminal"\|"fs",requestId?,maxBytes?}` |
| 2 `DATA` | 字节块；`seq` = 该块在通道内的字节偏移（从 0 起） |
| 3 `CREDIT` | 授予对端可再发字节数 |
| 4 `EOF` | 生产者不再产生字节；`seq`=总字节数 |
| 5 `CLOSE` | 通道终结；payload JSON `{reason:"eof"\|"cancelled"\|"error"\|"aborted",code?}`；`seq` 必须等于总字节数 |
| 6 `ERROR` | 通道级错误，随后必须 `CLOSE` |
| 7–9 | `PING`/`PONG`/`ABORT`（`ABORT` = 整条连接作废，所有通道 `aborted`） |

**多路复用规则**：通道由字节生产方先发 `OPEN`（stdin 由 DO 开，stdout/stderr/control/terminal/fs 由 helper 开）；每通道独立 `seq` 与信用窗口，**窗口互不借贷**；`seq` 与期望偏移不符 → `ERROR{SEQUENCE_VIOLATION}` 并 `CLOSE`，读侧不得跳过/重排掩饰；未知 type/version → `PROTOCOL_ERROR` + 关数据连接。

### 3.3 隔离规则（硬性）

控制 JSON 从不承载程序字节，程序字节从不当 JSON 解析。程序 stdout/stderr 只出现在 `kind=stdout|stderr`；PTC fd 7 只出现在 `kind=control`，两者窗口独立。`OPEN/CLOSE/CREDIT` 由传输层产生，程序无法伪造（helper 直接持有子进程 fd，这是不用 exec stdio 当传输的根本收益）。控制连接断则数据通道全 `aborted`，反之亦然——共享实例，不共享窗口。

### 3.4 限额

| 限额 | 默认 | 超限行为 |
|---|---|---|
| 控制帧/请求体 | 1 MiB | `FRAME_TOO_LARGE`/`PAYLOAD_TOO_LARGE` |
| DATA payload | 64 KiB | 发送方必须切块；接收方 `FRAME_TOO_LARGE` |
| 每通道信用窗口 | 1 MiB（授予粒度 256 KiB） | 发送方停在窗口内等 `CREDIT` |
| 每连接在途字节 | 8 MiB | 新通道 `CAPACITY` |
| 通道数/连接 | 32 | `CAPACITY` |
| 进程句柄/helper | 128（照 SSH 常量 ✅ `packages/ssh/ssh/src/protocol.ts:14`） | `CAPACITY` |
| 在途控制请求 | 128，其中 8 个保留给 ping/cancel/close | `CAPACITY` |

## 4. 方法表

通用：`params` 为 JSON 对象；失败 `error{code,message,retryable}`；路径一律容器内绝对路径；`policy` 与 `SandboxExecutionPolicy` 同形（`mode`/`workspaceRoot`/`additionalWritableRoots?`/`sessionId?` ✅ `packages/sandbox/sandbox/src/index.ts:31-56`）。

### 4.1 `fs.*`（⇄ `ctx.fs`，✅ `packages/fs/fs/src/index.ts:149-380`）

| 方法 | 请求 | 响应 | 领域错误 |
|---|---|---|---|
| `fs.resolve` | `{path,cwd?}` | `{target:{targetKey,displayPath}}` | `FS_IO_ERROR` |
| `fs.stat` | `{target}` | `Info \| null` | `FS_IO_ERROR` |
| `fs.lstat` | `{path,cwd?}` | `PathInfo \| null`（保留末级 symlink） | `FS_IO_ERROR` |
| `fs.readText` | `{target,maxBytes?}` | `{text}`；超 `maxTextBytes` 拒绝 | `FS_TOO_LARGE` `FS_NOT_TEXT` |
| `fs.streamText` | `{target}` | `{channel}`；`DATA` 为同语义文本块 | `FS_NOT_TEXT` |
| `fs.readBytes` | `{target,maxBytes}` | `{channel}`；总字节 ≤ maxBytes | `FS_TOO_LARGE` |
| `fs.readRange` | `{target,offset,length}` | `{channel}`；只传窗口内字节 | `FS_IO_ERROR` |
| `fs.listDir` | `{target,cursor?,limit?}` | `{entries[],next?}`（传输分页，语义仍是全部直接子项） | `FS_NOT_DIRECTORY` |
| `fs.write` | `{target,content,expected?,policy}` | `{operation,version,before,after}` | `FS_STALE_VERSION` `FS_SANDBOX_DENIED` `PAYLOAD_TOO_LARGE` |
| `fs.edit` | `{target,edit:{oldString,newString,replaceAll},expected?,policy}` | `{version,before,after}` | `FS_EDIT_NOT_FOUND` `FS_AMBIGUOUS_EDIT` |
| `fs.patch` | `{target,hunks,expected?,policy}` | `{version,before,after}` | `FS_PATCH_MISMATCH` |
| `fs.delete` | `{target,expected?,policy}` | `{before:string\|null}` | `FS_NOT_REGULAR_FILE` |
| `fs.move` | `{source,destination,options,policy}` | `{sourceDeleted,sourceBefore,destination,sourceFailure?}` | `FS_SAME_TARGET` |
| `fs.watch` | `{target}` | `{watchId}`；变更走 `notify watch/changed` | `WATCH_UNSUPPORTED` `CAPACITY` |
| `fs.watchClose` | `{watchId}` | `null`（幂等） | — |

`fs-ssh` 未实现 `watch`，基类直接拒绝 ✅（`packages/fs/fs/src/index.ts:117`）；ExecArm v1 列为可选能力，容器内用 inotify/chokidar，事件合并 ≥100 ms，每 watch 有 inotify 句柄上限 ❓（Q4）。`maxTextBytes`（默认 4 MiB）与 `fs.write` 的 `maxContentBytes`（4 MiB）是远程传输引入的边界，超限拒绝而非截断；大文件走 `streamText`，超大写入 v1 不支持（§9.1）。

### 4.2 `proc.*`（⇄ `ctx.subprocess`，✅ `packages/subprocess/subprocess/src/index.ts:140-169`）

| 方法 | 请求 | 响应 | 领域错误 |
|---|---|---|---|
| `proc.resolveExecutable` | `{command,env?}` | `{path}` | `SUBPROCESS_EXECUTABLE_NOT_FOUND` |
| `proc.spawn` | `{requestId,argv,cwd,env?,stdio:{stdin:"ignore"\|"pipe"\|"data",stdout:"pipe"\|"collect",stderr:"pipe"\|"collect",control?},collect?:{stdout?:{maxBytes,spill?},stderr?:{maxBytes,spill?}},graceMs,channels:{stdin?,stdout?,stderr?,control?}}` | `{id,pid}` | `SUBPROCESS_INVALID_ARGV` `SUBPROCESS_SPAWN_FAILED` |
| `proc.done` | `{id}`（`wait:true`） | `{outcome:{exitCode,signal},collected:{stdout?,stderr?},spills,heldOpen?}` | `UNKNOWN_HANDLE` |
| `proc.wait` | `{id}`（`wait:true`） | `{quiescent:boolean}` | `UNKNOWN_HANDLE` |
| `proc.kill` | `{id,signal?="SIGTERM",graceMs?}` | `{requested:"requested"\|"already-finished"}` | `UNKNOWN_HANDLE` |
| `proc.signal` | `{id,signal}` | `{delivered:number}` | `UNKNOWN_HANDLE`（可选能力；DSH seam 无此动词，供 PTC/终端使用） |
| `proc.readAt` | `{id,stream:"stdout"\|"stderr",from}` | `{text,nextOffset,lossy,spillPath?}` | `UNKNOWN_HANDLE` |
| `proc.list` | `{}` | `{ids[]}` | —（重连对账） |

**单次 spawn、先开后启**：DO 先 `OPEN` stdin 通道（带 `requestId`），helper 校验通道就绪后**只读一次**启动；重复 `requestId` 返回缓存结果而非再启动 ✅→⚠️。这替代 SSH 的 `prepare/start` 两阶段，并保留"流连接先于执行、启动至多一次"的性质 ✅ `docs/subsystems/ssh.md:21`。`stdio.stdout/stderr` 为 `"pipe"` 时字节走数据 WS；为 `"collect"` 时 helper 只留尾部并支持 `proc.readAt`（映射 `SubprocessCollect`/`collected.readFrom` ✅ `packages/subprocess/subprocess/src/types.ts:44-58,124-166`）。`stdio.control:"pipe"`（PTC fd 7）走独立 `kind=control` 通道，helper 必须真建立 fd 7，否则 spawn 失败（照 SSH 显式检查 ✅ `packages/ssh/ssh/src/helper-processes.ts:210-215`）。每次 spawn 建新 session/进程组；`proc.kill` 对整组 TERM→`graceMs`→KILL，补上 `container.exec`"只杀直接子进程"的缺口 ✅。

### 4.3 `pty.*`（⇄ `spawnTerminal` ⇄ `terminal-bash` ⇄ `ctx.terminals`）

| 方法 | 请求 | 响应 | 领域错误 |
|---|---|---|---|
| `pty.open` | `{requestId,argv,cwd,env?,rows,cols,terminalType,shellActivity?,graceMs,channels:{output}}` | `{id,pid}` | `PTY_UNAVAILABLE` `PTY_STARTUP_FAILED` |
| `pty.write` | `{id,data}` | `null` | `PTY_EXITED` `PTY_CLOSING` |
| `pty.resize` | `{id,cols,rows}` | `null` | `PTY_EXITED` |
| `pty.inspect` | `{id}` | `{processGroupId,inputWaiting} \| null` | `UNKNOWN_HANDLE` |
| `pty.activity` | `{id}` | `{state:"idle"\|"busy"\|"unknown",revision}` | `UNKNOWN_HANDLE` |
| `pty.signal` | `{id,signal:"SIGINT"\|"SIGTERM"\|"SIGKILL"\|"SIGTSTP"\|"SIGHUP"}` | `{processGroupId}` | `PTY_EXITED` |
| `pty.close` | `{id}`（`wait:true`） | `null`（幂等，等到会话静默） | — |

PTY 输出只经 `kind=terminal` 通道（单向 helper→DO）；输入只经 `pty.write` 控制 RPC，保持单写者与顺序；`pty.close` 必须等到 helper 能观察到的整组静默后才返回，不能只杀顶层进程。

### 4.4 `sandbox.*`

| 方法 | 请求 | 响应 |
|---|---|---|
| `sandbox.facts` | `{}` | `{platform:"linux",confinement:"container-vm",fileEffects:"provider-fence",egress:"do-intercept",enforcement:"partial"}` |
| `sandbox.confine` | `{argv,policy}` | `ConfinedArgv{argv,enforcement,denialSignatures,runnerFailureRules}` 或拒绝 `SANDBOX_UNAVAILABLE` |

v1 取舍：容器内没有可靠的 bwrap/Landlock ❓，`sandbox.confine` 对 `read-only`/`workspace-write` **一律 fail-closed**（`SANDBOX_UNAVAILABLE`），Kernel 的 `sandbox-execarm` 把 `danger-full-access` 作为唯一可用模式，并在审批/UI 如实披露"隔离来自 VM 边界，不来自 bwrap"——符合 `SandboxProvider.confine` 禁止静默未隔离放行的契约 ✅（`packages/sandbox/sandbox/src/index.ts:225`）。文件效果仍由每次调用的 `policy` 在 helper 侧由本地 fs provider 做模式围栏（策略落地）。

### 4.5 `jobs.*`

**v1 无 `jobs.*` wire 方法。** `ctx.jobs` 是进程内注册表（记录 + 输出环 + owner 语义）✅ `packages/jobs/jobs/src/index.ts:52-199`；Kernel 进 DO 后，job 记录属于 Kernel，job 进程属于 ExecArm：记录/owner 校验/`JOB_*` 留在 Kernel（`jobs-local` 不变），后台命令用 `proc.spawn`+`collect` 启动，输出用 `proc.readAt` 拉，`jobs.kill` 在 Kernel 侧转 `proc.kill`。容器/DO 重启 = 进程与记录一起消失，Kernel 必须把 job 标 `unknown`（不是"被杀了"），因为无跨实例进程表 ✅（`docs/dsh-cloudflare.md` §5）。跨实例作业应上 Workflows/Queues，而不是把 `jobs.*` 塞进本协议。

### 4.6 与 DSH seam 的一一对应

`ctx.fs` 的 16 个抽象方法 ✅ → `fs.*`，其中 `processPath`/`fileUrl`/`contains` 由 `targetKey` 在客户端本地派生（无 RPC），`readBytes`/`readByteRange` → `fs.readBytes`/`fs.readRange` + 字节通道；`ctx.subprocess.{resolveExecutable,spawn,spawnTerminal,terminalEnvironment}` ✅ → `proc.resolveExecutable`/`proc.spawn`/`pty.open`/`hello.enforcement.platform`；`SubprocessHandle` 的 `stdin/stdout/stderr/control` → 数据 WS 通道，`done/terminate/waitForExit/collected` → `proc.done`/`proc.kill`/`proc.wait`/`proc.readAt`；`SubprocessTerminalHandle.*` ✅ → `pty.*` + `kind=terminal`；`ctx.terminals`/`terminal-bash` 无需新 provider；`ctx.sandbox.confine` → `sandbox.confine`（v1 仅拒绝）；`ctx.jobs` 无 wire（§4.5）。

## 5. 语义

### 5.1 幂等与去重

每个请求带连接内唯一 `id`；helper 对已完成的 mutation/launch 保留有界去重表（默认 1024 项/60 s，按 `(armSession,id)`），同连接内重发同 `id` **返回缓存结果、不重复执行**。去重表随连接销毁，**不跨连接**：新连接的同 id 视为新请求。因此"响应丢失后重发"只允许发生在连接仍存活时（管理期限超时）；连接断开后不允许重发。纯观察方法天然可重试，不进表。

### 5.2 取消

Kernel 把 `AbortSignal` 映射为 `cancel{id}`；helper 在系统调用边界检查。已进入执行期的 `proc.spawn`/`fs.write` 取消**不回滚**：`cancel` 只承诺"开始终止"，结果报 `CANCELLED`，副作用可能已发生时同时给 `OUTCOME_UNKNOWN`（照 SSH："cancellation never replays an ambiguous mutation" ✅）。取消本身也走控制连接；控制连接断了就没有取消通道，只能靠租约清理——**"取消后一定清理干净"只在观察到 `proc.wait`/`pty.close` 成功后才成立**。

### 5.3 精确闭流与背压

每个输出通道以 `EOF` + `CLOSE{seq=总字节数}` 结束，接收方校验 `seq` 即"精确闭流"；连接死亡只产生 `ABORT`，绝不伪装成 `EOF`。子进程泄漏 fd 持住 stdout 时，helper 在 `graceMs` 后强制关闭通道并在 `proc.done` 报 `heldOpen`，如实说明"未观察到自然 EOF"。背压：接收方消费一帧才发 `CREDIT`，发送方窗口耗尽必须停发（不排队）；pipe 模式下窗口耗尽最终让子进程 `write(2)` 阻塞，内存与本地执行一致。接收方不得应用层无界缓冲：`AsyncIterable` 拉一次授一次信用，超在途上限直接 `CAPACITY`。

### 5.4 有界保留

pipe：保留 = 发送队列 ≤ 1 MiB/通道 + 64 KiB 帧。collect：保留 = `maxBytes` 尾部 + 可选 spill（容器内绝对路径，Kernel 用 `fs` 工具可读，因为同一执行世界 ✅）；越界读返回 `lossy:true` 与 `spillPath`。两模式互斥；collect 绝不为"以后可能有人读"而保留全量。

### 5.5 退出码、信号、超时归属

`proc.done`/`pty.close` 返回 Node 语义 `{exitCode:number|null,signal:string|null}`，**不携带超时/取消分类**，由持有 `AbortSignal` 的调用方判定原因 ✅（`SubprocessOutcome` 契约）。PTY 的 `exited` 同理，不推断"被谁杀"。

| 超时 | 归属 | 行为 |
|---|---|---|
| 一次工具调用的截止时间 | 消费者（Bash/PTC） | 触发 `cancel`，消费者分类 |
| 管理 RPC 观察期限（`deadlineMs`） | Kernel 客户端 | 只结束这次观察；可重发（连接内）或标 unknown |
| 长观察（`proc.wait`/`pty.close`） | 消费者 | `wait:true` 不受管理期限约束 ✅ |
| 终止宽限 `graceMs` | DSH spawn spec | helper TERM→KILL 的唯一宽限 |
| 租约 `leaseMs` | helper | 主动清理失联 Kernel 的受管范围 |
| 容器不活跃 / SIGTERM | Cloudflare（≤6 h / ≤15 min ✅） | 平台停实例；协议表现为 `CONNECTION_LOST`，不承诺清理 |

ExecArm **不设默认命令超时**（Cloudflare `exec` 本身没有 ✅）；超时永远是调用方的决定。

### 5.6 断连语义

| 断点 | 可观察事实 | Kernel 行为 |
|---|---|---|
| 请求尚未写出 | 未执行 | `CANCELLED`，可安全重试 |
| 已写出、无响应 | 可能已执行 | `CONNECTION_LOST`；mutation/launch 加 `OUTCOME_UNKNOWN`，**不重发** |
| spawn 返回后断连 | 进程可能仍活 | 句柄 `unknown`；新连接 `proc.list` → 补 `proc.kill`（同实例）或视为已死（不同实例） |
| 纯读已发出 | 无副作用 | 可重试（新请求、新 id） |
| PTY | 随连接/实例死 | `OUTCOME_UNKNOWN`；不宣称清理成功 |

## 6. 错误模型、版本协商、能力发现

### 6.1 拒绝码

| 层 | 码 | `retryable` | 含义 |
|---|---|---|---|
| 传输 | `PROTOCOL_MISMATCH` `PROTOCOL_ERROR` `FRAME_TOO_LARGE` `SEQUENCE_VIOLATION` `CREDIT_VIOLATION` | false | 协议/帧违规，关连接 |
| 会话 | `UNAUTHENTICATED` `HANDSHAKE_TIMEOUT` `CONNECTION_LOST` `LEASE_EXPIRED` | false | 认证/生命周期 |
| 容量 | `CAPACITY` `PAYLOAD_TOO_LARGE` | 视上下文 | 限额，调用方降级或拒绝 |
| 未知/取消 | `UNKNOWN_HANDLE` `OUTCOME_UNKNOWN` `CANCELLED` | 前两者 false | 旧 epoch 句柄 / 未观察到的结果 / 显式取消 |
| 域 | `FS_*`（16 个 ✅）、`SUBPROCESS_*`（7 个 ✅）、`PTY_*`、`SANDBOX_UNAVAILABLE` `SANDBOX_INVALID_POLICY`、`WATCH_UNSUPPORTED` | 按码 | 原样透传，Kernel 不翻译 |

未知 `code` 一律按不可重试处理；`error.message` 必填，`detail` 不得含凭据。

### 6.2 版本

`major` 不等 → 拒绝连接；`minor` 是增量（老 Kernel 必须忽略新方法/新字段；所需方法版本不足 → `PROTOCOL_MISMATCH` 并指明所需版本）；`patch` 不参与协商，只出现在 `instance.helperVersion`。部署不替换 warm 实例 ✅，镜像旧/DO 新（或反之）是常态，所以**能力协商每次连接都做**，`/version` 只用于运维观测。客户端方法白名单与 helper `features` 交叉校验，禁止"猜测支持"的调用。

### 6.3 能力发现与降级

`welcome.features` 至少含 `fs.watch`、`fs.byteRange`、`proc.collectSpill`、`pty`、`pty.activity`、`sandbox.confine`、`proc.reconcile`。缺失时：`fs.watch` → 工作区视图退回轮询并如实显示；`pty.activity` → `inspectActivity()` 返回 `unknown`（契约允许 ✅）；`sandbox.confine` → 仅 `danger-full-access`；`proc.collectSpill` → collect 只有内存尾部（`lossy`，无 `spillPath`）。降级必须显式，不得静默模拟。

## 7. 安全与隔离

- **隔离边界是 VM**：一租户一容器，容器内 root；`exec` 的 `user` 在 `durable_object` 下不降权 ✅（`docs/dsh-cloudflare.md` §11.5）。ExecArm 明确**不**声称能隔离同一容器内的恶意进程；要更强隔离只能一用户一容器（已是）或 microVM。
- **helper 不是额外信任边界**：token 防同容器另一进程误连/旧 proxy 串连，不防已攻陷的同用户进程（它能读 helper 的 env 与 `/proc`）。这条必须写进运维文档，不能拿 token 冒充租户隔离。
- **端口与出网**：helper 只听 loopback，唯一入口是 DO 的 `getTcpPort` ✅，镜像不 publish 端口、`enableInternet:false` ✅；出网由 `interceptOutboundHttp/Https`（上限 128 条 ✅）做白名单、AI Gateway token 注入与 SSRF 收敛，helper 不实现网络策略也不接受"放宽出网"参数。
- **凭据不进容器**：模型 key 留 DO/Secrets；`env` 走 `scrubbedParentEnv()` 语义（`KEY|PASSWORD|SECRET|TOKEN` 与 `DSH_*` 不隐式转发 ✅ `packages/subprocess/subprocess/src/index.ts:64-73`），显式条目才转发；spill/日志不得含凭据。
- **路径与审批**：helper 侧规范化 symlink/`..`，`targetKey` 对 Kernel 不透明 ✅，无 host 路径映射；ExecArm 没有 approver，危险操作在 DO 审批后下发，协议无"跳过审批"字段。
- **DoS 面**：帧/通道/请求/进程/文本流全有上限（§3.4），超限拒绝不排队；控制通道为 ping/cancel/close 保留额度，避免数据风暴饿死取消。

## 8. 验收清单与可测项

采用上游 E2B 重引入条件 ✅（`…/2026-09-11-remove-e2b-providers.md:41-43`），每条给可测断言：

| # | 条件 | 测什么 |
|---|---|---|
| T1 | **共享文件/进程坐标** | `fs.resolve` 的 `processPath` 与 `proc.spawn{cwd}` 同一命名空间：写文件→子进程 `cat` 可读；symlink/`..` 一致；`processPathFromHostPath()` 为 `undefined` |
| T2 | **策略落地** | `workspace-write` 下写 `workspaceRoot` 外 → `FS_SANDBOX_DENIED`；`read-only` 下写 → 拒绝；helper 不得静默放行；策略只能由 Kernel 下发 |
| T3 | **有界传输保留** | 消费者暂停时子进程持续写 stdout：DO 内存平稳、helper RSS 有界、子进程阻塞（不是被缓冲）；collect 尾部 ≤ `maxBytes`，越界读 `lossy`+`spillPath` |
| T4 | **控制进度独立** | stdout 窗口耗尽时 `fs.stat`、`pty.write`、fd 7 control 通道仍在 2×RTT 内完成；暂停 stderr 不影响 stdout |
| T5 | **精确闭流** | stdout 关闭而 stderr 仍开：先收 stdout `EOF`+`CLOSE{seq=bytes}`，进程 `done` 不被流拖死；泄漏 fd → `heldOpen` 如实；连接死亡只出现 `ABORT` |
| T6 | **受管取消** | 忽略 SIGTERM 的子进程在 `graceMs` 后被 KILL 且 `proc.wait=true`；启动前取消不产生进程；启动后取消给 `OUTCOME_UNKNOWN` 或可观察终止 |
| T7 | **断连不重放** | 在 `fs.write`/`proc.spawn` 飞行中断控制 WS：助手侧副作用计数 ≤1，Kernel 报 `CONNECTION_LOST`/`OUTCOME_UNKNOWN`，日志无重发 |
| T8 | 握手与版本 | major 不符拒绝；minor 不足按方法拒绝；token 错 401；数据 WS 不带 `armSession` 拒绝 |
| T9 | 帧与限额 | 畸形/超长/未知 type/seq 跳号/超信用 → 明确错误并关连接；`CAPACITY` 可路由 |
| T10 | 句柄纪元 | 新 helper 实例上旧 id → `UNKNOWN_HANDLE`；`proc.list` 只列本实例；租约到期后 `proc.list` 为空 |

T1–T7 是**上线门槛**：任一条只有源码/单测证据而没被 wire 级测试或真实容器组合跑过，都不能宣称"ExecArm 可用"（照 SSH ADR："source and built compositions must exercise those behaviors" ✅）。

## 9. 未决问题与 v1 取舍

### 9.1 v1 明确不做

LSP（需每条语言服务器两条长期流 + 文件快照一致性 + 诊断推送，v1 让 `ctx.lsp` 在 Kernel 侧缺席，产品能力损失照 `docs/dsh-module-split.md` §9.3 ✅）；browser-use（容器里跑 Playwright 重，走 Browser Rendering 或不做）；跨连接重附着（不续 offset、不续 PTY，只做观察+清理）；容器内 `sandbox.confine`（只 fail-closed）；>4 MiB 单次写、压缩、多数据连接、Windows；多租户共享一个 ExecArm（与 §7 矛盾，禁止）。

### 9.2 未决问题

| # | 问题 | 影响 | 需要的证据 |
|---|---|---|---|
| Q1 | `getTcpPort` 的 proxy 能否连到只绑 `127.0.0.1` 的 helper ❓ | 绑定地址与安全 | 一次真容器探测 |
| Q2 | 已建立 WS 是否持续占"每请求 6 条出站连接" ❓ | 是否必须合并成 1 条 | 官方澄清或压测 |
| Q3 | `start({entrypoint})` 与 `exec` 启动 helper 的差异（env、SIGTERM 传递、日志）❓ | 启动路径 | 真容器实验 |
| Q4 | 容器内 inotify 上限与 `fs.watch` 保真度 ❓ | `fs.watch` 是否进 v1 | 压测 |
| Q5 | 同实例短暂重连是否支持"只续观察不续流"的 `proc.list` 对账 | 减少 unknown | 原型 |
| Q6 | DO 128 MB 下 2 条 WS + 8 MiB 窗口 + 帧转发的余量 ❓ | 窗口默认值 | 长会话压测 |
| Q7 | helper 失联清理的 `orphanGraceMs` 取值与 DoS 平衡 | 资源回收速度 | 故障注入 |
| Q8 | 镜像内 helper 的升级策略（部署不换 warm 实例 ✅） | 能力偏斜 | 滚动发布演练 |
| Q9 | 跨 DO 驱逐的后台作业是否上 Workflows；spill 是否收进 R2 | 作业语义与大输出可恢复性 | 产品决策 |

**与 S2/S3 的接口**：本文只定义 Kernel ⇄ ExecArm 的执行面。会话日志/附件/设置走 S2 的 DO SQLite/R2（另一份 spec）；工作区文件在 S3 里由 ExecArm 在睡眠前推 R2，但**协议不负责耐久性**：ExecArm 的承诺永远是"实例存活期间正确"，耐久由 Kernel 的持久层承担。这条划清了 §1.1 的状态所有权，也是本协议能保持小的原因。
