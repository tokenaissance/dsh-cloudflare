# V2 SaaS 模块设计与重写清单

**原则**：只借模块边界与流程，代码全部重写在 Worker + D1 + DO + R2 栈上；不引入 SvelteKit/TanStack/ORM，不复制任何第三方代码。参考实现的模块清单见文末"来源边界"。

## 1. 模块映射

| 模块 | 参考能力 | 我们的实现 | 版本 |
|---|---|---|---|
| 身份 | 注册/登录、账户资料、注销 | **better-auth**：`user`/`session`/`account`/`verification` 表（email/password + OAuth）；`accounts` 作为租户资料 1:1 关联 `user.id`；`handle` 认领 | V2.0 |
| 角色 | 用户/管理员、权限表 | 只留 `accounts.role`（'user'/'admin'）；`/admin` 路由守卫；不做 permission 表 | V2.0 |
| 订阅/支付 | 计划、Checkout、Portal、webhook | Stripe：`plans`/`subscriptions`/`billing_events`；`/billing/webhook` 验签 + 幂等 | V2.0 |
| 用量 | 次数/额度 | `usage`（容器秒、token、存储）；DO 记账 + Cron 汇总 | V2.0 |
| 配额 | 超额拒绝/升级 | Worker 中间件 + `WorkspaceDO` 启动前双重检查；402/429 + 升级链接 | V2.0 |
| 控制台 | 账户/用量/账单页面 | `/app` 轻量 SPA（无图表库，纯 CSS 条形） | V2.0 |
| API Key | 生成/吊销/最近使用 | `api_keys`（SHA-256 hash、前缀展示）；`Authorization: Bearer ds_…` | V2.0 |
| 事件/审计 | 用户事件、通知 | `audit` + `events`（append-only）；邮件只发欢迎/账单（Stripe 自带发票） | V2.0 |
| 邀请码 | 注册门槛 | `invites`（code/max_uses/uses/expires） | V2.1 |
| 积分 | 预付费额度 | 不做；用量直接计费（避免两套余额体系） | V2.1（如需要） |
| 工单 | 支持工单 | 不做；`mailto:` 支持入口 | V2.1 |
| 分析 | 访问/转化统计 | 不做；`usage` + 控制台足够 | V2.1 |
| 文件 | 每用户存储 | 复用现有 R2 `a/<accountId>/...` | V2.0 |
| 团队/席位 | org、成员、邀请 | 不做；单用户账户 | V2.1+ |
| 营销/内容模块 | 博客、guest-post、ads、taxonomy | **全量保留模板实现**（不裁剪；用开关/导航控制是否展示） | V2.0 |

## 2. D1 schema：全量采用模板 + 4 张增量表

**决定**：不裁剪。模板已有的 30 张表（`user`/`session`/`account`/`verification`、`apikey`、`order`、`subscription`、`credit`、`role`/`permission`/`userRole`、`inviteCode`/`userInvite`、`ticket`/`ticketMessage`、`userEvent`、`aiTask`、`config`、`oauth*` 等）全部沿用，迁移脚本照用。

我方只加 4 张运行时表（全部 additive，不改模板表）：

```sql
-- 子域 handle 与应用用户的映射（允许多个历史 handle，含退役）
CREATE TABLE handles (
  handle TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  retired_at INTEGER
);

-- 每次容器生命周期一行：用于容器秒计量与审计
CREATE TABLE container_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  seconds INTEGER NOT NULL DEFAULT 0
);

-- 每用户每月用量聚合（容器秒/token；存储 V2.1 再加）
CREATE TABLE usage_period (
  user_id TEXT NOT NULL,
  period TEXT NOT NULL,          -- YYYY-MM
  container_seconds INTEGER NOT NULL DEFAULT 0,
  model_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, period)
);

-- Stripe webhook 幂等
CREATE TABLE billing_events (
  id TEXT PRIMARY KEY,
  stripe_event_id TEXT UNIQUE NOT NULL,
  user_id TEXT,
  type TEXT NOT NULL,
  at INTEGER NOT NULL
);
```

**字段映射**：应用用户 = `user`（better-auth）；OAuth 绑定 = `account`；订阅 = `subscription`；订单 = `order`；API key = `apikey`；邀请 = `inviteCode`/`userInvite`；预付费额度 = `credit`（V2.0 不用，保留）；租户资料 = `user` + `handles`。

## 3. 路由

| 路由 | 方法 | 说明 |
|---|---|---|
| `/app` | GET | 控制台 SPA（Assets），better-auth session 保护 |
| `/api/auth/*` | * | better-auth 路由（登录/注册/OAuth 回调/登出） |
| `/api/account` | GET/PATCH | 账户资料、handle 认领 |
| `/api/account/keys` | GET/POST/DELETE | API key 管理（仅显示前缀） |
| `/api/account/usage` | GET | 当月用量 + 计划上限 |
| `/api/account/sessions` | GET | 会话列表（代理 `SessionDO` list） |
| `/api/billing/checkout` | POST | 创建 Stripe Checkout（plan 升级） |
| `/api/billing/portal` | POST | 创建 Customer Portal 链接 |
| `/billing/webhook` | POST | Stripe 验签 + 幂等写 `billing_events`，更新 `subscriptions` |
| `/admin` | GET | 管理控制台（`role=admin`） |
| `/admin/accounts` | GET | 账户/用量/封禁 |
| `/v1/*` | * | 容器/API key 的 provider 面（已存在） |

## 3.5 子域鉴权与 DSH token 交接

- 域名：`BASE_DOMAIN=tokenaissance.com`；控制台 `app.tokenaissance.com`、API `api.tokenaissance.com`、租户 `<handle>.tokenaissance.com`；`app/api/www/admin/assets/dsh/new/blog/stats/mail/status/support` 为保留子域；未知 handle 回退模板。better-auth session cookie 域 `.tokenaissance.com`，`app.` 与 `<handle>.` 共用一次登录（代价：cookie 会发给该域下所有子域）。
- Worker 校验 session → `accounts.handle` → `WorkspaceDO`；容器侧 `/v1` 仍用 HMAC 服务令牌（`S2_SERVICE_SECRET`），与 better-auth 无关。
- DSH 自己的 launch token 是**进程级**的（启动时打印 `?token=`，凭据签名在容器内的 `client-connection/browser-session`）：`WorkspaceDO` 从容器输出捕获 token，**在服务端**完成 `GET /?token=…` 交换，拿到 `Set-Cookie`（cookie 名 = `前缀 + base64url(sha256(authority))`，`HttpOnly; SameSite=Strict; Path=/`）后**只在 DO 内存里保存 cookie**，对每个转发请求（HTTP + WS）注入该 cookie。
- **转发前剥掉 better-auth cookie**：租户子域转发到容器时，`Cookie` 头只保留 DSH cookie（由 DO 注入），better-auth session 不能进容器——容器里跑的是 agent 的任意代码。
- **token 与 DSH cookie 都不进浏览器 URL**：浏览器只持有 better-auth session；token 不出 WorkspaceDO，也不写日志。容器重启后旧 cookie 失效，DO 重新捕获+交换；转发收到 401 时先重试一次交换，仍失败则重启容器。
- 因此 DSH 子域的认证链是：**better-auth（浏览器↔Worker）→ DSH cookie（Worker↔容器，DO 持有）**，两层互不替代，且都不出现在用户侧 URL 里。

### 3.6 服务令牌的边界（容器侧 `/v1`）

- **谁用**：只有容器里的 provider（dsh 的会话事件/附件/凭据后端）。人类与控制台走 better-auth，SaaS 版 `/v1` **不再接受** better-auth session（去掉当前 `accessUser` 兜底）。
- **为什么不用 better-auth**：容器没有浏览器会话；把用户 session cookie 注入容器 = 把人类凭据交给 agent。
- **现状**：`v1.<b64(email)>.<b64(HMAC-SHA256(secret, email))>` —— 无过期、主体是 email、权限覆盖 `/v1/*`（**包括 credentials**）。
- **目标格式**：`v2.<b64(uid)>.<scope>.<exp>.<b64(HMAC(uid|scope|exp))>`：
  - 主体改用 `user.id`（ULID），不再用 email（邮箱可改）；
  - `exp` = 24h 或 2× 最大容器寿命，重启即换；
  - `scope` 至少区分 `session:rw`（sessions/blobs）与 `credentials:ro`（凭据只读）；
  - Worker 校验 HMAC + exp + scope；按账号 `token_epoch`（D1）支持撤销。
- **更彻底（W4）**：`enableInternet=false` + `interceptOutboundHttp` 由 Worker 注入身份，容器 env 里**没有令牌**可偷；容器只能经拦截器出网，改不了身份头。
- **泄漏面**：令牌在容器 env → agent 的 bash 可读 → 可能被写进会话事件/日志。所以必须：短 TTL + 可撤销 + `/v1` 每令牌限流 + 日志脱敏。
- **轮换**：轮换 `S2_SERVICE_SECRET` 会让所有在跑容器的 provider 401；需要"401 → WorkspaceDO 重启容器/重发令牌"的兜底。

## 4. 用量与配额

- **容器秒**：`WorkspaceDO` 记 `startedAt`；每次 fetch 心跳累加；`setInactivityTimeout` 触发前把 delta 写 D1（或由 Cron 兜底）。
- **token**：`SessionDO` 在 append `assistant/message` 时读 `usage.input_tokens/output_tokens` 累加到 `usage.model_tokens`（事件结构缺失则记 0，V2.1 再补网关侧统计）。
- **存储**：V2.0 只按计划上限约束写入（blob 限额 + 每账户对象数）；精确统计放 V2.1（R2 inventory / Cron list）。
- **执行点**：Worker 在转发 `<handle>` 与 `/v1` 前查配额；`WorkspaceDO.start` 再查一次（防绕过）。
- **超限**：402 + 控制台升级链接；不给"静默降级"。

## 5. 迁移与兼容

- 存储前缀：`u/<email>` → `a/<accountId>`（SessionDO 名、R2、KV）。上线前一次切换；旧数据只存在于冒烟环境，可丢弃。
- `accounts.handle` 与子域一一对应；改名保留 301 重定向窗口（V2.1）。
- 计费上线前先手动对账 2 个月（`usage` 表 vs Stripe meter）。

## 6. 来源边界

参考实现的 SaaS 层包含账户/角色/订阅/积分/邀请码/工单等模块，但其代码受第三方许可证约束、不可公开再分发。本文件只记录**模块边界与自研设计**，所有 DDL、路由、流程均为本仓库原创实现。
