# Cloudflare 事实复核（2026-11-15）

**用途**：逐条重核 `docs/dsh-cloudflare.md`（下称"原文档"）里 2026-11 抓取的 Cloudflare 事实，只依据官方文档，给出 ✅ 仍成立 / 🔄 有变化或需修正 / ❓ 官方文档未找到 的判定，并列出与原文档不一致之处。
**复核日**：2026-11-15（UTC）。**范围**：Containers、Durable Objects、Workers（Node 兼容与限额）、Workers 定价。**不含**：Sandbox SDK、Workers AI、R2 文档（原文档未引用其数字）。

## 1. 方法与来源

- 抓取方式：`curl -sSL` 取官方文档的 Markdown 源。`https://developers.cloudflare.com/containers/llms.txt` 给出每页的 `/index.md` 地址，直接取 Markdown（不是解析 HTML），因此下面的引文是文档原文。
- 每页头部有 `Last updated`，页尾 JSON-LD 有 `dateModified`；两者一致。下表"文档更新"列即该日期，抓取日统一为 2026-11-15。
- 旧路径 `/containers/platform-details/*`、`/containers/runtime-api/*` 已 404（文档站重构），本报告一律用新路径。`/changelog` 没有可解析的 Containers 条目，未引用。
- 判定：✅ 原文直证且与原文档一致（含"原文档说对了、只是没写全"）；🔄 原文与表述冲突、或原文档的措辞已被新语义覆盖；❓ 官方文档没有该说法（不是"我抓不到页面"）。

| # | 页面 | URL | 文档更新 |
|---|---|---|---|
| S1 | Limits and Instance Types | https://developers.cloudflare.com/containers/platform/limits/ | 2026-11-12 |
| S2 | Pricing（Containers） | https://developers.cloudflare.com/containers/platform/pricing/ | 2026-11-13 |
| S3 | Lifecycle of a Container | https://developers.cloudflare.com/containers/concepts/architecture/ | 2026-11-09 |
| S4 | Durable Object Container API | https://developers.cloudflare.com/containers/api/durable-object-container/ | 2026-11-09 |
| S5 | Execute commands | https://developers.cloudflare.com/containers/guides/execute-commands/ | 2026-11-09 |
| S6 | Use snapshots | https://developers.cloudflare.com/containers/guides/snapshots/ | 2026-11-13 |
| S7 | Handle outbound traffic | https://developers.cloudflare.com/containers/configuration/outbound-traffic/ | 2026-11-09 |
| S8 | Scheduling Policies | https://developers.cloudflare.com/containers/configuration/scheduling-policy/ | 2026-11-04 |
| S9 | Rollouts | https://developers.cloudflare.com/containers/configuration/rollouts/ | 2026-11-09 |
| S10 | Deploy Containers | https://developers.cloudflare.com/containers/guides/deploy/ | 2026-09-22 |
| S11 | FAQ（Containers） | https://developers.cloudflare.com/containers/faq/ | 2026-11-09 |
| S12 | WebSocket to container | https://developers.cloudflare.com/containers/examples/websocket/ | 2026-10-12 |
| S13 | Connect to Workers and Bindings | https://developers.cloudflare.com/containers/configuration/workers-connections/ | 2026-11-09 |
| S14 | Durable Objects Limits | https://developers.cloudflare.com/durable-objects/platform/limits/ | 2026-11-13 |
| S15 | Durable Objects Pricing | https://developers.cloudflare.com/durable-objects/platform/pricing/ | 2026-11-13 |
| S16 | DO Lifecycle | https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/ | 2026-10-30 |
| S17 | Node.js compatibility | https://developers.cloudflare.com/workers/runtime-apis/nodejs/ | 2026-08-12 |
| S18 | node:fs / net / http / streams / crypto / zlib | https://developers.cloudflare.com/workers/runtime-apis/nodejs/fs/ （其余同前缀） | 2026-04-23 |
| S19 | Workers Limits / Workers Pricing | https://developers.cloudflare.com/workers/platform/limits/ · https://developers.cloudflare.com/workers/platform/pricing/ | 2026-11-13 |

## 2. 逐条核对表

### 2.1 实例类型与计费（原文档 §9 表、§3 计费行）

| # | 断言（原文档） | 官方原文摘录 | 判定 | 对设计的影响 |
|---|---|---|---|---|
| C1 | lite/basic/standard 三档 | 六档：`lite 1/16·256 MiB·2 GB`、`basic 1/4·1 GiB·4 GB`、`standard-1 1/2·4 GiB·8 GB`、`standard-2 1·6 GiB·12 GB`、`standard-3 2·8 GiB·16 GB`、`standard-4 4·12 GiB·20 GB`（S1）。`dev`/`standard` 是 `lite`/`standard-1` 的别名 | 🔄 原表数字对，但少两档、未提别名 | §9 表需补 standard-3/4；大仓库/多 session 有更大档可选，不急着重构建 |
| C2 | 自定义实例 | `durable_object` policy 可用 `vcpu`/`memoryMib`/`diskMb`，下限 1/16 vCPU、256 MiB、2 GB（S1） | ✅ 原文档未提，属补充 | 可按 DSH 实测调内存，不必按档位跳 |
| C3 | 账户限额 | 每实例 vCPU 4 / 内存 12 GiB / 盘 20 GB；账户并发 15,000 vCPU、60 TiB 内存、300 TB 盘；镜像大小 = 实例盘；账户镜像存储 50 GB（S1） | ✅ 原文档未提，属补充 | 镜像必须 < 实例盘（lite 2 GB），原文档 §11 风险 6 成立 |
| C4 | 计费粒度 | "billed for every 10ms that they are actively running"；内存/盘按 provisioned，CPU 按 active usage（S2） | ✅ 原文档未写粒度 | 短 turn 计费很细，按活跃小时估算可行 |
| C5 | 免费额度 25 GiB·h / 375 vCPU·min / 200 GB·h | Workers Paid 含 `25 GiB-hours/month`、`375 vCPU-minutes/month`、`200 GB-hours/month`（S2、S19） | ✅ 完全一致 | 见 C10：额度会压低常驻成本 |
| C6 | 单价 | 内存 `$0.0000025/GiB-s`、CPU `$0.000020/vCPU-s`、盘 `$0.00000007/GB-s`；CPU 折 `$0.072/vCPU-h` | ✅ 一致 | 原文档 §9 的 CPU 单价正确 |
| C7 | 出网 $0.025/GB（NA/EU，含 1 TB/月） | 同；另 Oceania/Korea/Taiwan `$0.05`（含 500 GB）、其余 `$0.04`（含 500 GB）（S2） | ✅ 一致，需补分区 | 非 NA/EU 部署成本翻倍 |
| C8 | 快照成本 | "Snapshots are available at no charge during the public beta"；GA 后再公布价格（S2） | ✅ 原文档未提 | S2 在 beta 期免费，GA 后成本未知（风险） |
| C9 | basic 常驻 ≈ $7.3/月 | 复算：内存 1 GiB→$0.009/h，盘 4 GB→$0.001008/h，合计 $0.010008/h × 730 h = **$7.31**；扣免费额度（25 GiB-h、200 GB-h）后 **≈$7.03** | 🔄 数字量级对，但原表按"未扣额度"算 | 结论不变：basic 常驻是个位数美元/月 |
| C10 | lite/standard-1/standard-2 常驻 | 未扣额度：$2.01 / $27.75 / $41.63 每月；扣额度：**$1.74 / $27.48 / $41.35**。standard-3/4：$55.50 / $82.52（未扣额度） | 🔄 原表 $2.0/$27.8/$41.6 略高 1–4% | 成本结论不变，量级无误 |
| C11 | 每容器有独立 DO，另计费 | "each container has its own Durable Object"；DO 时长 400,000 GB-s/月含，请求 100 万/月含（S2、S15） | ✅ 原文档未提 DO 计费 | 一个常驻 DO 约 328,500 GB-s/月，仍在免费额度内，成本可忽略 |

### 2.2 磁盘与快照（原文档 §3 "磁盘临时"行、§6 S2、§11 风险 1）

| # | 断言 | 官方原文摘录 | 判定 | 影响 |
|---|---|---|---|---|
| D1 | 容器盘临时 | "All disk is ephemeral by default. When a Container instance goes to sleep, the next time it starts, it uses a fresh disk from the container image."（S3、S11） | ✅ 一字不差 | `$DSH_HOME` 必丢，S1/S2/S3 仍是主线 |
| D2 | 快照 beta | "Container snapshots are in public beta."（S6） | ✅ 仍是 beta，未 GA | 不能把 S2 当唯一持久层 |
| D3 | 快照只存文件系统 | 存 "writable root filesystem"，不存 "memory, running processes, or separately mounted filesystems"；从快照启动会**重跑 entrypoint**（S4） | ✅ 一致（原文档"不存 /run"见 D3b） | 恢复后需要重新拉起 dsh 进程，首字节预算不变 |
| D3b | "不存 `/run`" | 全文没有 `/run`；只有 "separately mounted filesystems" | ❓ 官方未点名 /run | 不要把"/run 一定不存"写成事实，按"挂载点不保证"设计 |
| D4 | 30 天保留期 | "30 days from creation or the most recent restore"；每次恢复刷新 TTL；暂不能自定义 TTL（S1、S6） | ✅ 一致 | 30 天不够就当缓存用 |
| D5 | 大小上限 ≤20 GB | "Maximum snapshot size 20 GB"（S1） | ✅ 一致 | basic 4 GB 盘远低于上限，不是瓶颈 |
| D6 | 快照不可变、不可列/删、不可跨镜像 | "Snapshots are immutable"；"tied to the Container image version... not portable to a different image"；"does not provide methods to list or delete them"；无 dashboard 列表（S6、S4） | ✅ 原文档未提，属补充 | 换镜像即作废旧快照；没有 GC API，只能靠 30 天 TTL |
| D7 | 快照需要 `durable_object` policy | "only supported for applications that use the `durable_object` scheduling policy"，`default` policy 不能创建/恢复（S6、S4） | 🔄 原文档未写前提 | 若用已弃用的 default policy，S2 直接不可用 |
| D8 | 快照不支持 jurisdiction | "Snapshots do not support jurisdiction selection."（S6） | ✅ 补充 | 数据驻留方案里 S2 不能当合规载体 |

### 2.3 `container.exec`（原文档 §3 "进程 API"两行、§7）

| # | 断言 | 官方原文摘录 | 判定 | 影响 |
|---|---|---|---|---|
| E1 | 三条标准流 | `stdin: ReadableStream \| "pipe"`、`stdout: "pipe" \| "ignore"`、`stderr: "pipe" \| "ignore" \| "combined"`（S4） | ✅ 一致 | 控制通道只能寄生于流或 getTcpPort |
| E2 | 无额外 fd | API 面只有上述三项，无 fd/SCM_RIGHTS 类参数；文档未出现 "file descriptor" 字样 | ✅ 结论成立（属"API 面推断"，非原句） | E2B 死因同样适用，C′ 的控制通道要另设 |
| E3 | 无内建超时 | "`exec()` has no built-in timeout. Use `kill()` to request termination"（S4、S5） | ✅ 一致 | 超时要自己加，且 kill 不是硬期限 |
| E4 | `output()` 全量进 DO 内存 | "`output()` holds all of the output in the memory of the Durable Object, where it counts toward the memory limit"（S4） | ✅ 一致 | DO 内存 128 MB（S19），大输出会 OOM；必须并发读流 |
| E5 | pty 可用 | `pty: boolean \| {cols, rows}`；`true` = 80×24；pty 下 stdin 默认 `"pipe"`、stderr 强制 `"combined"`、行尾转 `\r\n`；`resize()` 1..65535（S4） | ✅ 一致，细节更多 | DSH terminal 可直连，但只剩一条合并流 |
| E6 | kill | `kill(signal?)`，默认 `SIGTERM(15)`，取值 1..64；**只作用于 exec 起的那个进程**，`bash -c` 的子孙继续跑，`output()` 会等它们退出（S4） | ✅ 一致 | 进程树要自己收（`timeout`/进程组） |
| E7 | `user` 不降权 | "`user` does not restrict a process in a deployed container with the `durable_object` scheduling policy. Every process has the same Linux capabilities as `root`"；必须传 `uid:gid`，只传 uid 反而以 root 运行（S4） | ✅ 比原文档更强 | 一租户一容器是硬边界，§11 风险 5 成立 |
| E8 | env 只给 PATH | exec 的进程只收到 `env` 里的变量 + `PATH`，不继承 `start()` 的 env（S4） | ✅ 补充 | 每个 exec 都要显式传环境变量，否则模型 key 等拿不到 |
| E9 | 取消语义 | 传 `AbortSignal` 会 SIGKILL；不要直接传 `AbortSignal.timeout()`/`request.signal`（进程退出后再 abort 会抛 internal error）（S4） | ✅ 补充 | DO 层实现 cancel 时要包一个 AbortController |
| E10 | exec 不启动已停容器 | "It does not start a stopped container. It waits for a container that is still starting."（S4） | ✅ 补充 | 每次调用前先查 `running`/就绪检查 |

### 2.4 入口与 WebSocket（原文档 §3 "HTTP/WS 入口"行、§8）

| # | 断言 | 官方原文摘录 | 判定 | 影响 |
|---|---|---|---|---|
| N1 | `getTcpPort(8080).fetch(request)` 透传 WS upgrade | 官方示例注释："Return the port response directly to preserve the WebSocket upgrade."（S12）；`getTcpPort()` 返回 `Fetcher`（S4） | ✅ 一致 | `dsh web` 可原样反代，§5 组件映射成立 |
| N2 | 还有 TCP connect | `getTcpPort(8080).connect("10.0.0.1:8080")` 返回 socket（S4） | ✅ 补充 | C′/helper 控制面可用独立 TCP 连接 |
| N3 | 入站只有 HTTP（经 Worker） | "end-users cannot make non-HTTP TCP or UDP requests to a Container instance"（S3） | ✅ 一致 | 容器不能被当成"机器"直接连 |
| N4 | 容器与 DO 同位置 | "Durable Objects and their associated Container instances are not guaranteed to run in the same location."（S3） | 🔄 原文档 §1 图默认同机 | 反代多一跳跨区，WS 延迟与出网定价要按实际位置算 |

### 2.5 生命周期、活跃判定（原文档 §3 后四行、§8）

| # | 断言 | 官方原文摘录 | 判定 | 影响 |
|---|---|---|---|---|
| L1 | 无固定最长运行时间 | "Cloudflare does not stop a container instance after a fixed maximum runtime."（S11） | ✅ 一致 | 长 turn 不会被"到点杀" |
| L2 | SIGTERM 最多等 15 min 再 SIGKILL | "Sends `SIGTERM` to the main process... Waits up to 15 minutes... Sends `SIGKILL` if the process is still running."（S3、S11、S9） | ✅ 一致 | 必须做"随时被杀→重启→恢复" |
| L3 | `setInactivityTimeout` ≤ 6 h | "must be greater than `0` and at most 6 hours (`21600000`)"；每个 DO 实例各自设置，DO 重启（如部署）后丢失（S4） | ✅ 一致 | 每次 DO 重建都要重设，构造器里也要补 |
| L4 | 不设 timeout 的默认行为 | "Without a timeout, Cloudflare stops the container shortly after the Durable Object becomes inactive."（S4） | ✅ 补充 | 不存在"默认常驻" |
| L5 | "容器内代码不算活动" | 官方只以 DO 事件定义活跃（"becomes inactive when it stops receiving requests"），没有"容器内代码不算活动"的原句（S3、S16） | ❓ 结论对但无直证 | 仍按"长 turn 需 alarm 心跳"设计，但见 L6 |
| L6 | 挂起 I/O 能续命 | "Pending I/O and open outbound connections prevent a Durable Object from being evicted"，举例含 service binding、DO RPC、出站 `fetch()`、`monitor()`、`waitUntil()`、`setTimeout`/`setInterval`；**每个操作最多 15 min**（S16）。`exec` 的输出流未点名，属同类挂起 I/O（⚠️） | ✅ 新事实 | 一次 `monitor()`/长请求就能把 DO 按住 15 min；>15 min 才必须 alarm |
| L7 | WS 保活 | "Calling `accept()` on a WebSocket in an Object will incur duration charges for the entire time the WebSocket is connected"（S15）；"An open WebSocket can keep the Durable Object active"（S12） | ✅ 一致 | "打开页面就不睡"成立；用 Hibernation API 可让 DO 休眠、容器按 timeout 停 |
| L8 | 冷启动 1–3 s | "Container cold starts can often be in the 1-3 second range"（S3、S11） | ✅ 一致 | 首字节预算 3–8 s 仍合理（dsh 启动耗时仍 ❓） |
| L9 | OOM 行为 | 无 swap；OOM 后实例报错并重启（S11） | ✅ 补充 | 内存档位要留余量 |

### 2.6 部署与镜像更新（原文档 §3 "部署不换 warm 实例"行、§8 "部署"行）

| # | 断言 | 官方原文摘录 | 判定 | 影响 |
|---|---|---|---|---|
| R1 | 新镜像/新 env 只对新实例生效 | 分 policy：`default` 下 "the rollout replaces container instances with copies that run the target image"，默认 `[10, 100]` 步进，逐实例 SIGTERM→15 min→SIGKILL；`durable_object` 下 "The Durable Object code decides whether to stop the running Container and start it with the new image or let it continue"（S9、S3） | 🔄 不再是无条件成立 | 版本偏斜窗口仍存在，但"只影响新实例"只对 `durable_object` policy 成立 |
| R2 | 部署顺序 | "Worker code goes live on deploy before any application-wide Container rollout finishes"；三步非事务（S3、S10） | ✅ 一致 | 要 `/version` + 兼容窗口 |
| R3 | 运行中 `start()` 抛错 | "`start()` throws an `Error` when the container is already running."（S4） | ✅ 一致 | 幂等包装必须自己写 |
| R4 | 调度策略现状 | **`default` scheduling policy is deprecated**；`durable_object` policy 是 **public beta**；policy 不可变，换 policy 要重建应用和全部实例（S8） | 🔄 原文档完全未提 | 方案应直接按 `durable_object` policy 设计，并接受 beta 风险 |
| R5 | 镜像来源 | `durable_object` 下 `image` 必须来自 `ctx.container.images`（digest 固定）或托管镜像 `cloudflare/debian-trixie`（内置 Node.js 24.20.0 / Debian Trixie slim）（S4、S8） | ✅ 补充 | 原文档 §10 的 `node:24-trixie-slim` 有官方对应镜像，可省自建 |

### 2.7 Durable Objects 限额（原文档 §3 "DO 限额"行、§11 风险 7）

| # | 断言 | 官方原文摘录 | 判定 | 影响 |
|---|---|---|---|---|
| Q1 | 每对象 10 GB | "Storage per Durable Object 10 GB"（SQLite-backed，Workers Paid）（S14） | ✅ 一致 | S3 存全量 JSONL 只够单用户级别，需配额 |
| Q2 | CPU 30 s/请求，可调 5 min | "CPU per request 30 seconds (default) / configurable to 5 minutes of active CPU time"；用 `limits.cpu_ms: 300000`，按 DO 定义（类）全局调（S14） | ✅ 一致 | 是"每类"而不是"每请求"可调；上下文压缩仍可能撞墙 |
| Q2b | 30 s 的重置语义 | "Each incoming HTTP request or WebSocket message resets the remaining available CPU time to 30 seconds"（S14） | ✅ 补充 | 流式 turn 里每条 WS 消息都重置预算，长 turn 未必撞限 |
| Q3 | 每请求 6 条同时出站连接 | "Simultaneous outgoing connections/request 6 (same as Workers)"（S14、S19） | ✅ 一致 | 反代 WS+HTTP+R2+模型时确实容易踩 |
| Q4 | DO 内存 128 MB | "Memory per isolate 128 MB"（S19） | ✅ 补充 | `output()`、R2 中转、附件都必须流式 |
| Q5 | WS 消息 32 MiB | "WebSocket message size 32 MiB (only for received messages)"（S14） | ✅ 补充 | dsh 的 WS 帧要远小于此 |
| Q6 | 单对象 1000 rps 软上限 | "An individual Object has a soft limit of 1,000 requests per second"（S14） | ✅ 补充 | 单用户足够 |
| Q7 | 出站请求体 100 MiB | DO/Containers 经出站 handler 的**单次** HTTP 请求体上限 100 MiB，超了 413；流式/分片不绕过（S14、S1） | ✅ 新事实 | R2 同步大文件必须 multipart |

### 2.8 Workers 的 Node 兼容（原文档 §3 "Workers 的 Node"行、§0 第 1 条）

| # | 断言 | 官方原文摘录 | 判定 | 影响 |
|---|---|---|---|---|
| W1 | `node:fs` = 内存 VFS，`/tmp` 每请求清空 | "The Workers Virtual File System (VFS) is a memory-based file system"；"the contents of `/tmp` are not persistent and are unique to each request"；`/bundle` 只读；时间戳恒为 epoch；`fs.watch`/glob 不支持（S18） | ✅ 一致 | host 不能进 Worker，结论不变 |
| W2 | child_process/sqlite/worker_threads 是 stub | 三者都在 "Non-functional stub modules" 表：`node:sqlite` 自 compat date `2026-01-29`、`node:child_process`/`node:worker_threads` 自 `2026-03-17` 自动启用为 stub（S17） | ✅ 一致 | D（纯 Worker）仍不可行 |
| W3 | `net` 是真的 | `net.Socket`/`connect` 可用（走 `cloudflare:sockets`）；但 "the `net.Server` class is not supported by Workers"（S18） | 🔄 措辞过宽 | 没有"监听端口"，只有出站连接 |
| W4 | `http` 是真的 | 客户端 `http.get/request` 是 `fetch` 包装；服务端 `http.createServer` 需额外开 `enable_nodejs_http_server_modules` 并用 `httpServerHandler` 适配（S18） | 🔄 需限定 | 不能直接跑 `node:http` 监听；`dsh web` 的 webServer 进不了 Worker |
| W5 | streams/crypto/zlib 是真的 | `node:stream` 🟢、`node:crypto` 全支持（少数例外：DSA/DH keypair、argon2、randomUUIDv7、ed448/x448、FIPS 手动开关）、`node:zlib` gzip/deflate/brotli（S17、S18） | ✅ 一致 | zstd 编解码仍不在列（会话日志压缩在 Worker 内不可用） |
| W6 | 启用方式 | compat date ≥ `2026-08-04` 默认同时启用 `nodejs_compat` + `nodejs_compat_v2`（S17） | ✅ 补充 | 新项目不用写 flag |
| W7 | VFS 计入内存 | "the total size of all temporary files... count towards your Worker's memory limit"（S18） | ✅ 补充 | 与 Q4 叠加 |

### 2.9 出网、白名单与密钥（原文档 §3、§5、§7、§10 P3）

| # | 断言 | 官方原文摘录 | 判定 | 影响 |
|---|---|---|---|---|
| G1 | 用 `interceptOutboundHttp` 做出网 | `interceptOutboundHttp(addr, binding)`，另有 `interceptOutboundHttps`、`interceptAllOutboundHttp`（S4、S7） | ✅ 一致（并有新方法） | 方案成立 |
| G2 | `enableInternet:false` 时未拦截域名解析超时 | "only traffic that an intercept handles can leave the container"；"Every other lookup times out"（S4、S7） | ✅ 一致 | 白名单天然生效 |
| G3 | 非 HTTP 协议 | "Outbound intercepts only handle HTTP and HTTPS traffic. Other traffic never reaches an outbound handler."；`enableInternet:false` 下直接拒绝（S7） | 🔄 原文档未写 | `git+ssh`、裸 TCP、任意端口全部不可用；npm 走 HTTPS 才可行 |
| G4 | HTTPS 拦截的前提 | 容器必须信任 `/etc/cloudflare/certs/cloudflare-containers-ca.crt`；CA 是运行时临时文件，必须在 entrypoint 里刷新 trust store（S4、S7） | 🔄 原文档未写 | 镜像 entrypoint 要加 CA 安装步骤，否则模型/包管理 HTTPS 全失败 |
| G5 | 拦截生命周期 | "An intercept lasts until the container stops"；每次 start 后要重注册（S7、S13） | 🔄 原文档未写 | 容器重启后出网策略必须重放，否则静默断网 |
| G6 | 128 条上限 | 容器共 128 个 entry，HTTP/HTTPS/all 共享；一个 hostname 占 2 条（v4+v6）→ **最多 64 个 hostname 目标**（S4） | 🔄 原文档只写"128 条" | 白名单域名预算按 64 个算 |
| G7 | 拦截不可删、可换 | "You cannot remove an intercept while the container runs"；重注册替换 handler，已有连接不中断；用 `props` 换策略（S4、S7） | ✅ 补充 | 策略热更新只能"替换 handler" |
| G8 | 密钥注入 | outbound handler 在 Workers runtime 跑，"can hold secrets that the container itself never sees"；用 `props` 做 per-instance；`redirect:"manual"` 防止凭据跟随跳转；HTTPS 拦截按 TLS server name 匹配（Host 头不可信）（S7） | ✅ 一致 | 原文档 §10 P3 验收清单可直接用 |
| G9 | `interceptAllOutboundHttp` 只管 80 | "routes outbound HTTP requests on port `80`"；HTTPS 要另注册 `interceptOutboundHttps("*")`（S4） | ✅ 补充 | 只注册 all 会漏掉 443 |
| G10 | 出站体积 | 单请求体 100 MiB 默认上限（见 Q7） | ✅ 新事实 | S1 同步分片 |

## 3. 差异汇总（对照 `docs/dsh-cloudflare.md`）

| # | 文档位置 | 现表述 | 2026-11-15 官方口径 | 判定 |
|---|---|---|---|---|
| X1 | §3 表"部署不换 warm 实例"、§8 "部署" | 新镜像/新 env 只对新实例生效 | 取决于 scheduling policy：`default` 会用 rollout 替换运行中实例；`durable_object` 才是"应用代码决定何时换" | 🔄 |
| X2 | §3 表"磁盘临时" | 快照 beta（只存文件系统、30 天、≤20 GB） | 全部成立，但**快照仅 `durable_object` policy 可用**；不可跨镜像版本；无 list/delete API；恢复会重跑 entrypoint | 🔄（补前提） |
| X3 | §3 表"计费"、§9 成本表 | 四档实例、单价、含 25 GiB·h / 375 vCPU·min / 200 GB·h | 单价与额度全对；实例共六档（多 standard-3/4），另有自定义档；计费粒度 10 ms；原表未扣免费额度，常驻成本高估 1–4% | 🔄 |
| X4 | §3 表"Workers 的 Node" | `net/http/streams/crypto/zlib` 是真的 | `net` 无 `net.Server`；`http` 服务端需额外 flag + `httpServerHandler`；streams/crypto/zlib 成立 | 🔄 |
| X5 | §3 表"活跃判定" | 容器内代码不算活动；`setInactivityTimeout` ≤6 h | 后半句直证；前半句无原文，官方只按 DO 事件定义活跃；另：挂起 I/O 可按住 DO 最多 15 min/操作 | ❓（结论可用，缺直证） |
| X6 | §3 "进程 API 是真的" | 有 PTY、有流、有 exitCode、无内建超时 | 成立；补：kill 只及直接子进程、env 只给 PATH、pty 强制 combined、abort 陷阱 | ✅（补细节） |
| X7 | §3 "没有额外 fd" | exec 只给三条标准流 | 成立（文档无 fd 概念，API 面仅三流） | ✅ |
| X8 | §5 组件表、§7 出网 | `interceptOutboundHttp/Https`（128 条上限） | 上限是 128 entry / 最多 64 hostname；HTTPS 需装 CA；拦截每次容器启动都要重注册；只拦 HTTP/HTTPS，其它协议直接拒 | 🔄 |
| X9 | §7 "关掉 DSH 沙箱层" | bwrap/Landlock 在托管 VM 不可靠 ❓→预估不可用 | 容器跑在独立 Firecracker microVM（自有内核），文档没有 userns/LSM 的说明 | ❓ 仍未核实 |
| X10 | §6 S2 | "不存内存/进程/挂载/`/run`" | 文档只说 "separately mounted filesystems"，没点名 `/run` | ❓（/run 部分） |
| X11 | §9 成本 | basic ≈$7.3/月；CPU 另计；出网 $0.025/GB | 量级对；扣额度后 ≈$7.03；未计 DO/Workers（一个常驻 DO 在免费额度内）；快照 beta 期免费、GA 定价未公布 | 🔄 |
| X12 | §11 风险 6 | 镜像尺寸：lite 2 GB 盘 | 成立，且官方明确"镜像大小 = 实例盘"、账户镜像存储 50 GB | ✅ |
| X13 | §11 未核实 "sandbox-shim" | exec 是否需要镜像内置 sandbox-shim ❓ | Containers 文档全文无 sandbox-shim 字样 | ❓ 仍是开放问题 |
| X14 | §1 图、§5 | 容器 1:1 挂一个 DO | 成立；补：DO 与容器**不保证同位置**，实例重启可能换位置 | ✅（补一句） |
| X15 | 全文 | 未提 scheduling policy | `default` 已弃用、`durable_object` 是 public beta、policy 不可变；`durable_object` 不支持 `max_instances` | 🔄（新增章节） |

## 4. 对 S1 / S2 / S3 的影响

**S2（快照）**：三项新约束改变了它的定位。其一，快照只在 `durable_object` policy 下可用，而这个 policy 本身仍是 public beta、`default` 已弃用——S2 等于"beta 里的 beta"，不能作为 B 方案成立的唯一前提。其二，快照绑定镜像版本、不可跨镜像迁移，且没有 list/delete API、30 天 TTL——每次换镜像（dsh 升级）就作废全部快照，发布流程必须"先起新实例、重建 home、再打新快照"，不能"恢复旧快照再 docker pull"。其三，beta 期免费、GA 定价未公布，成本模型里只能记 0 并标注风险。结论：S2 继续只做加速层，S1 仍是真相。

**S1（R2 同步）**：出网规则比原文档更严：只有 HTTP/HTTPS 能被拦截，`enableInternet:false` 下 `git+ssh`、裸 TCP、任意端口全部不通；HTTPS 拦截要求镜像 entrypoint 信任 `/etc/cloudflare/certs/cloudflare-containers-ca.crt`；拦截在容器停止后失效，每次 start 必须重放；白名单上限是 64 个 hostname；经 outbound handler 的单请求体上限 100 MiB。对同步器的直接影响：R2 读写必须走 `WorkerEntrypoint` 绑定并分片（>100 MiB 的对象用 multipart），凭据注入只能放在 handler 里且要 `redirect:"manual"`，`npm install`/`git clone` 的域名要算进 64 个名额，模型与 registry 域名的 HTTPS 拦截必须配 CA 刷新，否则首次启动就全链路失败。

**S3（换 `sessionPersistence` 后端）**：容量与算力约束已核实：DO 每对象 10 GB、内存 128 MB、CPU 30 s/请求（只能按 DO 类调到 5 min，且每条入站 WS 消息会重置预算）、每请求 6 条同时出站连接；而一个常驻 DO 每月约 328,500 GB-s，落在 400,000 GB-s 免费额度内。也就是说 S3 的瓶颈不是存储费，而是"10 GB 能装多少会话事件""压缩/组装是否撞 30 s CPU""反代 + R2 + 模型调用是否撞 6 条连接"。设计上应把"事件写 DO SQLite"与"上下文压缩放 Queues/Workflows"分开算账，并按 64 个出站 hostname、100 MiB 请求体、128 MB 内存三条硬线做验收。

## 5. 未找到 / 无法核实（❓）

1. "容器内代码不算活动"没有官方原句（见 L5）；官方只以 DO 的请求/事件定义活跃。结论可推得，但不能标 ✅。
2. `/run` 是否在快照范围内（见 D3b）：官方只说"separately mounted filesystems"。
3. `container.exec` 是否需要镜像内置 `sandbox-shim`：Containers 全部页面无此词。
4. 容器 VM 内 `bwrap`/Landlock/user namespace 是否可用：文档只说明是 Firecracker microVM + 独立内核，没有内核参数或 LSM 说明。
5. 快照 GA 日期与 GA 后定价：只写 "will share pricing details when snapshots reach general availability"。
6. 快照"恢复后再写"的性能：只说明快照不可变、后续修改要重打，未提 COW/写放大。
7. `default` policy 的 `max_instances` 上限、以及并发实例数的账户级配额：账户限额只给 vCPU/内存/盘/镜像存储，没有实例数一栏。
8. 每页的 `Last updated` 是文档编辑时间，不等于该事实的生效时间；本报告只把它当"抓取时的文档状态"。
9. 容器冷启动之外的"dsh 进程启动耗时"：官方文档不涉及，仍属 DSH 侧实测项（原文档 §11 已标 ❓）。

## 6. 复核计数

- 逐条核对表共 **73** 条断言：✅ **59**、🔄 **12**、❓ **2**（❓ 为 D3b、L5）。
- 差异表 X1–X15 共 **15** 处：🔄 **7**、✅ **4**（"原文对、只是没写全"）、❓ **4**。最要紧的三处是：**scheduling policy 的弃用/beta 状态（X15）**、**部署/镜像更新语义随 policy 分叉（X1）**、**出网只支持 HTTP/HTTPS 且 HTTPS 要装 CA、拦截要重注册（X8）**。
- 没有发现"定价变化"或"限额变化"级别的推翻性变化：§9 的单价与四档数字全部仍对，§3 的 DO 限额、SIGTERM 15 min、快照 30 天/20 GB、6 h 上限、1–3 s 冷启动全部仍对。
- 抓取失败：无（19 个来源全部 HTTP 200）。仅旧路径 404，已改用新路径。

## 6. 部署实测补充（2026-11-16，dsh-cloudflare-saas）

- **容器网络**：Cloudflare 容器里接口是 `cfeth0`（`10.0.0.1/24`），`lo` 之外没有 `eth0`；`/etc/hosts` 只有 `localhost`，`getent hosts $(hostname)` 为空。
- **`hostname -i` / `hostname -I` 返回空**：entrypoint 不能依赖它做 `--host`；需要轮询 `ip -4 -o addr show scope global`（或 node `os.networkInterfaces`）——接口在 PID 1 启动后才 up，必须重试（约 20 s）。
- **`*.tokenaissance.com/*` 通配路由会抢走 `dsh.tokenaissance.com`**（当前 GUI 主机），破坏现有环境；生产路由只放 `app.tokenaissance.com/*`，租户子域必须用专用通配子域或 per-handle Custom Domain。
- **OAuth 凭据不能调 Custom Domain / DNS API**（`Method not allowed for this authentication scheme`）；这些操作需要 API token（Zone DNS/Workers Routes 权限）。
