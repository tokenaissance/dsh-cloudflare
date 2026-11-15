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

## 2. D1 schema（V2.0）

```sql
CREATE TABLE plans (
  id TEXT PRIMARY KEY,                 -- free | pro
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL DEFAULT 0,
  stripe_price TEXT,                   -- price_xxx
  included_container_seconds INTEGER NOT NULL DEFAULT 0,
  included_tokens INTEGER NOT NULL DEFAULT 0,
  max_containers INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,                 -- ULID
  email TEXT UNIQUE NOT NULL,
  handle TEXT UNIQUE,
  role TEXT NOT NULL DEFAULT 'user',   -- user | admin
  plan TEXT NOT NULL DEFAULT 'free',
  status TEXT NOT NULL DEFAULT 'active', -- active | suspended | deleted
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE subscriptions (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  plan TEXT NOT NULL,
  stripe_customer TEXT,
  stripe_subscription TEXT,
  status TEXT NOT NULL,                -- active | past_due | canceled
  period_end INTEGER,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE usage (
  account_id TEXT NOT NULL,
  period TEXT NOT NULL,                -- YYYY-MM
  container_seconds INTEGER NOT NULL DEFAULT 0,
  model_tokens INTEGER NOT NULL DEFAULT 0,
  storage_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, period)
);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,                -- ds_xxxx 前 8 位，用于展示
  hash TEXT NOT NULL,                  -- SHA-256(token)
  last_used_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE billing_events (
  id TEXT PRIMARY KEY,
  stripe_event_id TEXT UNIQUE NOT NULL,
  account_id TEXT,
  type TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE audit (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  actor TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  at INTEGER NOT NULL
);
```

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

- better-auth session cookie 的域设为 `.dsh.example`，`<handle>` 子域与 `/app` 共用一次登录。
- Worker 校验 session → `accounts.handle` → `WorkspaceDO`；容器侧 `/v1` 仍用 HMAC 服务令牌（`S2_SERVICE_SECRET`），与 better-auth 无关。
- DSH 自己的 launch token 是**进程级**的（启动时打印 `?token=`，凭据签名在容器内的 `client-connection/browser-session`）：`WorkspaceDO` 从容器输出捕获 token，浏览器首次访问子域时 303 到 `/?token=…` 换 DSH cookie；容器重启后旧 cookie 失效，Worker 重新捕获并再跳一次。
- 因此 DSH 子域的认证链是：**better-auth（我们）→ DSH token（容器）**，两层互不替代。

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
