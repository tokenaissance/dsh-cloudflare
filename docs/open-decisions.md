# 未决设计清单

> A/B/C/D 组已按建议值落成 ADR：[`decisions.md`](decisions.md)。本文件保留未决项（E/F 与 Proposed 复核）。

更新时间：2026-11-15。已定项不在此列（见文末）。

## A. 阻塞 V2-M0（现在必须定）

| # | 决策 | 选项 | 建议 |
|---|---|---|---|
| A1 | 域名与路由（**已定**） | — | `BASE_DOMAIN=**tokenaissance.com**`；控制台 `app.tokenaissance.com`；API `api.tokenaissance.com`；租户 `<handle>.tokenaissance.com`；保留 `app/api/www/admin/assets/dsh/new/blog/stats/mail/status/support`；cookie 域 `.tokenaissance.com`（共享面待确认：接受 / 一次性交接 / 租户挪回 `*.dsh`）；DNS `*.tokenaissance.com` 通配（已有记录优先）；未知 handle 回退模板 |
| A2 | handle 规则 | 自动生成（邮箱前缀+冲突后缀）/ 用户自选；保留字；改名 301 窗口 | 自动生成、可改一次、保留字表；旧 handle 301 90 天 |
| A3 | better-auth 登录方式 | email/password / Google / GitHub；邮箱验证（Resend） | 先 email/password + 邮箱验证；OAuth 后加 |
| A4 | DSH token 交界的 authority | DO 转发 Host=`container`（现方案）/ 透传真实 Host | 先 `container`；`--trusted-host`/`--public-url` 用真实域名，实测 WS |
| A5 | 数据前缀切换（**已定**） | — | 现在就切 `u/<email>` → `a/<uid>`；`WorkspaceDO` 的 id 用 `ws:<uid>`（handle 只做路由查表） |
| A6 | 模板裁剪（**已定：不删**） | — | **全量保留** marketing/blog/guest-post/ads/taxonomy 等模块，不做裁剪；只做功能开关/导航隐藏，不删代码 |
| A7 | 旧 agent 运行时清理 | 模板自带的 `AgentSession`/`Sandbox`/`ExecEgressGateway` DO 与 `/agent` 路由 | 保留还是删除待定（与 A6 的“全量保留”原则相关） |

## B. 配额与计量（V2-M1）

| # | 决策 | 建议 |
|---|---|---|
| B1 | Free/Pro 配额数字（容器分钟、token、存储、并发） | Free：60 min/月、200k token、1 GB、1 容器；Pro：1000 min、5M token、20 GB、2 容器（先拍数字再调） |
| B2 | 计量来源 | 容器秒：`container_sessions`；token：`assistant/message.usage` 汇总；存储 V2.0 只做写入上限 |
| B3 | 超限行为 | 硬上限 + 402/429 + 升级链接；不静默降级 |
| B4 | 欠费/宽限 | `past_due` 保留 7 天只读，之后停容器；恢复即恢复 |
| B5 | 结算周期 | 自然月（UTC）；每月 1 日对账 |

## C. 计费（Stripe）

| # | 决策 | 建议 |
|---|---|---|
| C1 | 价格与周期 | Free/Pro 月付；Price ID 存 D1 `plans` 表（可换价） |
| C2 | 用量上报 | Stripe meter events（按月聚合），对账以本地 `usage_period` 为准 |
| C3 | 税务/币种 | USD、先不开 Stripe Tax（V2.1 再说） |
| C4 | 试用/退款 | 14 天试用；退款走 Portal 人工 |

## D. 运行时与基础设施

| # | 决策 | 建议 |
|---|---|---|
| D1 | 出网策略（W4） | 先 `enableInternet=true` 跑通，W4 收紧；白名单：`api.deepseek.com`、`github.com`、`registry.npmjs.org`、`pypi.org`、`files.pythonhosted.org` |
| D2 | 容器规格 | `lite`；`max_instances=1`；`sleepAfter=15m` |
| D3 | 快照策略 | 手动 + 停止前；定时（每 10 min）放 V2.1；25 MiB 上限 → 分片 manifest |
| D4 | DO 归档 | 90 天冷数据 → R2，保留头行；不做 VACUUM |
| D5 | 多区域 | V2.1；V2.0 单区域 |
| D6 | 事件 read 流式 | 上游未提供；S2 容器侧分页，S3 待上游 |

## E. 安全 / 合规 / 运营

| # | 决策 | 建议 |
|---|---|---|
| E1 | 公开仓库 license | MIT / Apache-2.0 / 转 private（老问题，未答） |
| E2 | 数据删除/导出（GDPR） | 级联删 DO/R2/KV/D1；导出 JSONL + 附件 zip；7 天冷静期 |
| E3 | 滥用防护 | 邮箱验证 + 登录限流 + 每 IP 注册上限；Free 无卡 |
| E4 | 审计/支持 | admin 读用户数据需二次确认 + 审计记录；日志脱敏 token/凭据 |
| E5 | SLO/告警 | 首字节 p95 < 8s、turn 成功率 > 99%、容器重启率；告警到邮件 |
| E6 | 合规文本 | ToS + 隐私政策（Stripe/Cloudflare 为准），V2-M4 前必须有 |

## F. 工程流程

| # | 决策 | 建议 |
|---|---|---|
| F1 | 两仓库关系 | 公开 `dsh-cloudflare` 保留运行时+文档；私有 `dsh-cloudflare-saas` 是应用；运行时改动先公开、再同步私有 |
| F2 | 版本策略 | 类型基线 rc.3、运行时 rc.1；升级一次只动一层 |
| F3 | 测试矩阵 | 容器 E2E、DO 驱逐、token 交接、配额边界；CI 用 buildx（本机 legacy builder 不行） |

## 已决定（供对照）

S2 架构；不排期 S3；一用户一容器；两 DO 拆分；better-auth 登录；全量模板 schema；服务令牌 v2 方向（uid/scope/exp）；token 不进浏览器 URL；工作区 R2 快照；私有 SaaS 仓库 + 公开运行时仓库。
