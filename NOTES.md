# 继续设计的入口（NOTES）

这个仓库是"研究"不是"实现"。下一次在 DSH 里接着做时，先读这三段：**已定**、**未决**、**下一步产物**。

---

## 1. 已定的决策（除非有新证据，不要重新讨论）

| # | 决策 | 理由 |
|---|---|---|
| D1 | **不重写 DSH**，用一个新的 `workerd` bundle + provider 家族把 Cloudflare 接进去 | host 侧 131 行插件里 95 行平台无关；上游已用同一手法接过 SSH（`packages/ssh/*`） |
| D2 | **执行面留在 Container**，做成 `ExecArm`（fs/spawn/pty 的 HTTP+WS 协议），不试图在 Worker 里模拟进程 | Workers 的 `node:child_process` 是 stub；容器 `exec` 有 PTY、有流、有 exitCode，足够 |
| D3 | **先 S2 再谈 S3**：先让会话日志离开容器（`sessionPersistence` → DO SQLite），再决定内核是否进 DO | S2 风险低、收益确定（容器可丢、历史免唤醒），且是 S3 的地基 |
| D4 | **不是"一会话一容器"，而是"一用户一 ExecArm"** | 容器 1:1 挂在 DO 上；Kernel 与 ExecArm 分开才能让 Kernel 常驻、ExecArm 睡觉 |
| D5 | **路由用子域，不用路径前缀** | SPA、`/plugins/*`、`/api/remote.mux` 同源；前缀要处理 base path 与 WS 路径，风险不值当 |

> **Gate 0（S3 的前置测量）已量**：166 个真实会话里工具执行占墙钟 **54.9%**（161 个严格口径 53.0%）、零工具会话 **0/166**；判据（>60% 不做 S3；无 exec >50% 或 <30% 则 S3 有正收益）**都没命中**，落在中间、偏"不优先 S3"。证据、口径、局限与复现见 `docs/gate0-measurements.md`；D3 不变，S2 仍先做。

## 2. 未决问题（按重要性）

1. **ExecArm 的控制通道怎么做？** Cloudflare `exec` 只给三条标准流，没有额外 fd。选项：(a) 容器里跑 helper，开一个 TCP 端口当控制面，用 `getTcpPort` 连；(b) 单流帧复用 + 通道级流控。判据：PTC/`run_code` 是否需要"控制流量与程序 stdout 独立前进"。
2. **`sessionPersistence` 的 DO 版要不要保留 JSONL 的所有语义？** 代号（generation）、`vN→vN+1` 迁移链、独占发布、`revision` token、`flock` 租约。DO 单写者让租约消失，但**导出/迁移**仍需一个物理形态（JSONL 被 `session-log-export` 与用户下载依赖）。
3. **v1 是否接受"不能运行时装插件"？** 静态打包让 `dsh plugin` / plugin-market 失效。若要保留，需要"构建期安装 + 签名包"或一个装插件的构建服务。
4. **PTY/LSP/browser-use 的远程化边界。** `ctx.terminals` 可由 `exec(pty:true)` 直接承接；LSP 与 browser-use 在 v1 是否直接放弃？
5. **模型密钥放哪？** 推荐 `interceptOutboundHttp` 注入 AI Gateway token（容器内不留 key）；但 DSH 的 `credentials` 若仍要写本地，需换 KV/Secrets 后端。
6. **Kernel DO 的 CPU 预算。** 30 s/请求（可调 5 min）。上下文组装 + 压缩是唯一可能撞墙的地方；要不要把压缩放到 Workers 之外的 Queues/Workflows？
7. **多租户与配额。** 一用户一容器，并发上限、`MAX_LIVE`、计费对账（`settle-pending` 形状）还没设计。
8. **上游跟随策略。** S3 要动 `webserver` / `api-gateway` / `client-modules` 这些上游高频改动区；分叉后每季度 rebase 的成本要提前估。

## 3. 下一步该产出的四份东西

- [ ] **ExecArm 协议 spec**：方法表（fs.* / proc.* / pty.*）、帧格式、背压、取消、断连不重放、验收清单（抄 E2B 重引入条件：共享坐标、策略落地、有界保留、控制独立、精确闭流、受管取消、不重放）。
- [ ] **DO SQLite schema**：`sessions` / `events(session_id, seq)` / `projections`，以及 `SessionHandle{read,append,flush,close}` 的映射与迁移路径。
- [ ] **`workerd` 打包脚本设计**：`!!js` 预求值 → 静态行表 → `ctx.plugin` 入口；`/plugins/*` 与 SPA 进 Assets；typert descriptor 静态化。
- [x] **S0 测量脚本**：抽 100 个真实会话，量「工具执行占墙钟比例」「零 exec 会话比例」「首次工具调用延迟容忍度」——这是 S3 的 Gate。**已量**（实际纳入 166 个会话）：工具占墙钟 **54.9%**、零工具会话 **0/166**、首次工具延迟 p50 1584 ms；**两条判据均未命中**，S3 维持"不优先"。详见 `docs/gate0-measurements.md`。

## 4. 引用与基线

- DSH 源码：`deepseek-harness@0.2.2-alpha.2`，git `5bda6f45`。文中 `packages/...:line` 均指该提交。
- Cloudflare：2026-11 抓取的官方文档（Containers / Durable Objects / Sandbox / Workers Node compat / Pricing / Limits）。
- 对标：同组织下另一款把 agent 产品部署到 Cloudflare 的内部实现，其形状分析见 `docs/dsh-cloudflare.md` §1 与 §12。
- 记号：✅ 直证 ｜ 📄 自述 ｜ ⚠️ 推断 ｜ ❓ 未核实。
