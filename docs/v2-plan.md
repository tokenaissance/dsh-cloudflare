# V2 计划：直接做产品化（账户 / 计费 / 控制台 / 配额）

**决定**：不先发 V1 的"无账户"形态，直接按 V2 范围设计并实现。运行时（W0–W4）仍是前置，但**身份模型从第一天就是账户**，不做"单用户临时方案"再返工。

> 模块级设计与重写清单见 [`v2-saas-modules.md`](./v2-saas-modules.md)；A/B/C/D 组决策见 [`decisions.md`](./decisions.md)。

## 1. 范围

**V2.0 做**：

- 账户：**better-auth** 注册/登录（email/password + OAuth，D1 session）→ 自动开户；`handle`（子域）认领/改名；账户设置；删除/导出。
- 计费：Stripe 订阅 + 用量计费；Free/Pro 两档；Stripe Customer Portal；webhook 对账。
- 控制台：`app.<BASE_DOMAIN>` 的轻量控制台（账户、用量、会话列表、API key、账单入口）。
- 配额与限流：每账户的容器分钟、模型 token、存储、并发容器数；超额拒绝并给升级入口。
- 用量计量：容器秒（WorkspaceDO 记录）、token（事件里的 usage 汇总）、存储（R2/DO 尺寸）。
- 多租户隔离：一账户一容器、一账户一 DO 命名空间、R2/KV 前缀按账户隔离；数据删除可审计。
- API Key：`ds_…` 前缀 + SHA-256 存储，用于程序化访问 `/v1`。

**V2.0 不做**（留 V2.1+）：团队/组织与席位、SSO（SAML）、多区域放置、S3 内核拆分（仍 gated）、自助发票/税务、Marketplace。

## 2. 身份与数据模型（D1）

```sql
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,            -- ULID；所有存储前缀用它，不用 email
  email TEXT UNIQUE NOT NULL,
  handle TEXT UNIQUE,             -- <handle>.<BASE_DOMAIN>
  status TEXT NOT NULL,           -- active | suspended | deleted
  created_at INTEGER NOT NULL
);
CREATE TABLE subscriptions (
  account_id TEXT PRIMARY KEY,
  plan TEXT NOT NULL,             -- free | pro
  stripe_customer TEXT,
  stripe_subscription TEXT,
  status TEXT NOT NULL,           -- active | past_due | canceled
  period_end INTEGER,
  seats INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE usage (
  account_id TEXT NOT NULL,
  period TEXT NOT NULL,           -- YYYY-MM
  container_seconds INTEGER NOT NULL DEFAULT 0,
  model_tokens INTEGER NOT NULL DEFAULT 0,
  storage_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, period)
);
CREATE TABLE api_keys (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER);
CREATE TABLE audit (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, actor TEXT, action TEXT, detail TEXT, at INTEGER);
```

**存储前缀改为 `a/<accountId>/...`**（会话事件在 `SessionDO` 的 `sessions:<accountId>`；R2 `a/<accountId>/...`；KV `a/<accountId>/...`）。当前 `u/<email>` 只用于本地冒烟，上线前替换。

## 3. 架构增量

| 组件 | 增量 |
|---|---|
| Worker | `/account/*`（JSON API）、`/app/*`（控制台 SPA，走 Assets）、`/billing/webhook`（Stripe 验签）、`/billing/portal`；`accountId` 解析与配额中间件 |
| Assets | 控制台 SPA（小：账户、用量、会话、账单），`/app` 路由；DSH SPA 仍在 `<handle>` 子域 |
| D1 | **全量采用模板 schema（30 张表）** + 4 张增量表：`handles` / `container_sessions` / `usage_period` / `billing_events`（见 `docs/v2-saas-modules.md` §2） |
| `WorkspaceDO` | 启动前查配额；启动/停止写 `container_seconds`；超限返回 402/429 + 升级链接 |
| `SessionDO` | 事件 append 时汇总 `usage`（assistant/message 里的 token 数）→ 定期写 D1 |
| R2 | 按账户前缀；生命周期（Free 30 天 / Pro 1 年）；存储用量统计（bucket inventory 或对象计数） |
| Cron | 每月生成 usage 对账单；Stripe 用量上报（meter events）；过期数据清理 |
| Stripe | Checkout（开户/升级）、Customer Portal（降级/发票）、webhook（`invoice.paid`/`payment_failed`/`subscription.updated`） |

## 4. 计费与配额

- **Free**：1 容器、每月 N 容器分钟 + M token、存储 ≤ S；超额拒绝。
- **Pro**：月费 + 用量单价；软上限（预警）+ 硬上限（超额拒绝，避免账单爆炸）。
- **防滥用**：Free 需邮箱验证 + 每卡（如有）限额；容器出网白名单（W4）；异常用量告警。
- **对账**：`usage` 表是账单真相；Stripe meter 只做上报；每月差额告警。

## 5. 里程碑（在 W0–W4 之上）

| 阶段 | 内容 | 出口 |
|---|---|---|
| V2-M0（2 周） | D1 schema、开户、handle 认领、`a/<accountId>` 前缀、控制台壳 | 登录后自动开户，子域可用 |
| V2-M1（2 周） | 配额检查 + 三项计量 + 超限拒绝 | Free 账户打到上限被拒 |
| V2-M2（2 周） | Stripe 订阅/用量/Portal/webhook | 付费升级、发票、失败重试 |
| V2-M3（2 周） | 控制台（用量、会话、API key、删除/导出） | 自助完成全流程 |
| V2-M4（1–2 周） | 审计、限流、support 工具、SLO 告警 | 可对外运营 |

## 6. 风险

1. **计费正确性**：用量漏记/重记 = 收入或信任损失；先手动对账 2 个月再全自动。
2. **滥用**：Free 档被当免费算力；依赖配额 + 出网白名单 + 速率限制。
3. **合规**：ToS/隐私政策、GDPR 删除/导出、Stripe PCI（不碰卡号）。
4. **返工点**：`u/<email>` → `a/<id>`、KV 最终一致（凭据放 DO）、控制台与 DSH SPA 的路由边界。
5. **成本**：V2 比 V1 多约 6–8 人周；控制台和计费是主要增量。

## 7. 待拍板

1. 计费：**Stripe**（推荐）还是别的？
2. 登录：**better-auth**（模板自带）——已定；CF Access 不再作为应用登录。
3. 账户模型：V2.0 **单用户账户**（推荐），团队/席位放 V2.1？
4. 区域：V2.0 **单区域**（DO placement 就近），多区域放 V2.1？
