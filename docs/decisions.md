# 决策记录（ADR）

**状态标记**：Accepted（已生效）｜Proposed（按建议值，待拍板）｜Superseded。
未列入的 E/F 组见 [`open-decisions.md`](open-decisions.md)。

---

## A1 域名模型（Accepted）

**背景**：控制台、provider API、租户子域需要一个互不冲突的命名空间；better-auth cookie 要跨控制台与租户子域共享。

**决定**：
- `BASE_DOMAIN = tokenaissance.com`
- 控制台 `app.tokenaissance.com`；provider API `api.tokenaissance.com`；租户 `<handle>.tokenaissance.com`
- 保留子域（不映射容器，交给模板/各自服务）：`app`、`api`、`www`、`admin`、`assets`、`dsh`（现有 GUI）、`new`、`blog`、`stats`、`mail`、`status`、`support`
- better-auth cookie 域 `.tokenaissance.com`（`app.` 与 `<handle>.` 共享登录）
- DNS：`*.tokenaissance.com` 通配 CNAME 到 Worker；已有显式记录的子域（`new.`/`dsh.`/`app.` 等）优先，不受影响

**理由**：租户用一级子域（`alice.tokenaissance.com`）更短、更像产品；控制台沿用 `app.tokenaissance.com`。

**后果**：
- 通配记录会把**所有未显式配置的子域**带到 Worker；因此 dispatch 对未知 handle 必须回退到模板（不能 404），且保留子域表要覆盖现有主机。
- cookie 域 `.tokenaissance.com` 会发给该域下所有子域；必须 `HttpOnly` + `Secure`，任何子域被攻破都可能带走会话（另外要防**悬空 CNAME / 子域接管**拿到 cookie）。
- **替代方案已复核**：因为租户在 apex（`<handle>.tokenaissance.com`），把控制台放到 `app.dsh.tokenaissance.com` **并不能**收窄 cookie（cookie 域仍要覆盖 `<handle>.tokenaissance.com`）。真正可行的只有：(a) 接受 `.tokenaissance.com` 共享；(b) 一次性交接 + 每租户 host-only cookie（POST 自动提交，不进 URL，代码量更大）；(c) 把租户挪回 `<handle>.dsh.tokenaissance.com`，cookie 收窄为 `.dsh.tokenaissance.com`。
- `api.` 必须先于 handle 判断（已实现）。

---

## A2 handle 规则（Accepted）

**决定**：从邮箱 local-part 自动生成（`[a-z0-9-]`，1–63）；冲突时加 `-2`…；允许改一次，旧 handle 301 保留 90 天；保留字表与 A1 一致，另加 `support`/`help`/`status`/`mail`。

**理由**：自动生成降低注册摩擦；一次改名够用；301 窗口保证旧链接不散。

**后果**：`handles` 表记录 `retired_at`；dispatch 只查有效 handle。

---

## A3 登录方式（Accepted）

**决定**：better-auth，先开 email/password + 邮箱验证（Resend）；OAuth（Google/GitHub）后加；session 存 D1，cookie `HttpOnly`、`SameSite=Lax`（跨子域需要）、`Secure`；登录/注册端点限流。

**理由**：模板已内置 better-auth；邮箱验证能挡机器注册；OAuth 需要外部 client id/secret，可后置。

**后果**：需要 Resend key 与发信域名；`SameSite=Lax` 时跨站回调要验证；未验证邮箱不能创建容器。

---

## A4 DSH token 的 authority（Proposed）

**决定**：DO 转发时 Host 固定为 `container`（当前实现）；容器启动带 `--trusted-host <handle>.dsh.tokenaissance.com` 与 `--public-url https://<handle>.dsh.tokenaissance.com`（用于 UI 生成绝对 URL）；DSH cookie 名按 `sha256(authority)` 绑定，authority 为 `container`，因此 cookie 只在 DO 内使用。

**理由**：Host 透传会让 cookie 名随租户变化，且容易与 `--trusted-host` 校验冲突；固定 authority 最简单。

**后果**：必须实测 WebSocket upgrade 时 `Origin`/`Host` 校验；若 DSH 拒绝，改为透传真实 Host 并同步调整 cookie 名。

---

## A5 数据前缀（Accepted）

**决定**：`a/<uid>/...`（DO 命名空间 `sessions:<uid>`、`ws:<uid>`、R2/KV 前缀）；不再用 email。

**理由**：邮箱可改；uid 稳定；避免跨账号迁移。

**后果**：上线前一次切换（当前只有冒烟数据）；`handles` 表负责 handle→uid。

---

## A6 模板模块（Accepted）

**决定**：**全量保留** marketing/blog/guest-post/ads/taxonomy 等模块，不删代码；用功能开关/导航控制展示。

**理由**：模板完整可用、后续可能要；删除会造成上游同步冲突。

**后果**：构建体积与路由数量增加；需要开关表/配置项。

---

## A7 旧 agent 运行时（Accepted）

**决定**：`AgentSession`/`Sandbox`/`ExecEgressGateway` 代码**保留**；`/agent` 路由 302 到 `https://<handle>.<BASE_DOMAIN>`（未登录回 `/sign-in`）；产品只跑 dsh 容器。

**理由**：与 A6 "全量保留"一致；不让用户看到两套 agent；保留代码便于回退。

**后果**：两套 DO 同时注册（migrations 里都在）；部署成本略增；需在导航里隐藏旧入口。

---

## B1 配额数字（Proposed）

**决定**：Free：60 容器分钟/月、200k token、1 GB 存储、1 并发容器；Pro：1000 分钟、5M token、20 GB、2 并发。

**理由**：覆盖单用户轻量使用；成本可控；数字先拍再按账单调。

**后果**：写进 `plans` 表；超额拒绝；Free 档无卡。

---

## B2 计量来源（Accepted）

**决定**：容器秒 → `container_sessions`；token → `SessionDO` append `assistant/message` 时累加 `usage.input_tokens/output_tokens`；存储 V2.0 只做写入上限（blob 25 MiB、每账户对象数），精确统计 V2.1。

**理由**：事件里已有 usage；避免额外网关依赖；存储精确统计成本高。

**后果**：事件缺 usage 时记 0（需回填/网关侧统计补）；`usage_period` 每月聚合。

---

## B3 超限行为（Accepted）

**决定**：硬上限：容器启动前与 `/v1` 写入前检查，超限返回 402/429 + 控制台升级链接；不静默降级。

**理由**：避免账单爆炸与静默失败；用户知道为什么被拒。

**后果**：前端要处理 402；升级后需重试。

---

## B4 欠费/宽限（Accepted）

**决定**：Stripe `past_due` 保留 7 天只读（可读历史、不可启动容器）；之后停容器并标 `suspended`；补款恢复。

**理由**：给用户修正支付的时间；防止无限白用。

**后果**：需要定时任务检查；通知邮件。

---

## B5 结算周期（Accepted）

**决定**：自然月（UTC）；每月 1 日对账（`usage_period` vs Stripe meter）；差额告警。

**理由**：与 Stripe 账单周期一致；便于对账。

---

## C1 价格与周期（Proposed）

**决定**：Free/Pro 月付；Price ID 存 `plans` 表（可换价不发版）。

**理由**：改价不需要改代码；Stripe Price 可新建。

**后果**：`plans` 行与 Stripe Price 需要同步脚本。

---

## C2 用量上报（Accepted）

**决定**：Stripe meter events 按月聚合上报；**本地 `usage_period` 是账单真相**；每月对账。

**理由**：Stripe meter 可能丢/延迟；本地账本可审计。

**后果**：需要幂等上报（按 period 一行）；对账脚本。

---

## C3 税务与币种（Proposed）

**决定**：USD；V2.0 不开 Stripe Tax；发票由 Stripe 生成。

**理由**：先跑通收款；税务复杂度高，V2.1 再说。

**后果**：跨境税务风险由运营承担；后续开 Tax 需迁移。

---

## C4 试用与退款（Proposed）

**决定**：14 天 Pro 试用（需卡）；退款走 Customer Portal 人工审批。

**理由**：降低试用门槛；退款少数人工处理。

---

## D1 出网策略（Proposed）

**决定**：W0–W3 用 `enableInternet=true` 跑通；W4 切 `enableInternet=false` + `interceptOutboundHttp` 白名单：`api.deepseek.com`、`github.com`、`registry.npmjs.org`、`pypi.org`、`files.pythonhosted.org`；容器内装 Cloudflare CA。

**理由**：先通后紧；白名单覆盖模型/git/npm/pip 四类常用。

**后果**：W4 后 git+ssh 不可用（只能 https）；拦截失效时静默断网，需要健康检查。

---

## D2 容器规格（Accepted）

**决定**：`lite`；`max_instances=1`（一用户一容器）；`sleepAfter=15m`。

**理由**：单用户工作区足够；控制成本。

**后果**：重负载用户需要升配（V2.1）。

---

## D3 快照策略（Proposed）

**决定**：手动 `dsh-snapshot.sh` + 停止前快照；定时（每 10 min）放 V2.1；25 MiB 上限 → 分片 manifest（`snapshot.manifest.json` + `part-XX`）。

**理由**：先保证关键路径；分片解决大仓库。

**后果**：停止前触发需要容器钩子；分片恢复要校验。

---

## D4 事件归档（Proposed）

**决定**：`last_append_at` 90 天 → 导出 JSONL 到 R2 → 删 `events` 保留头行；不做 VACUUM。

**理由**：DO 10 GB 限制；保留头行做血缘与导出锚点。

**后果**：冷会话读取变两步（头 + R2）；需要导出器。

---

## D5 区域（Accepted）

**决定**：V2.0 单区域（DO placement 就近）；多区域 V2.1。

**理由**：简化计费与一致性；用户分布尚不明确。

---

## D6 事件 read 流式（Accepted）

**决定**：V2.0 用分页（2000 事件/2 MiB）；流式 read 等上游接口。

**理由**：上游 seam 无流式；分页已满足 S2。

**后果**：大会话首屏慢；S3 进 DO 后 128 MB 风险（已评估）。
