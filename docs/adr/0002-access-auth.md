# ADR-0002：浏览器用 Access JWT，容器用每容器服务令牌

- 状态：Accepted（2026-11-15）
- 上下文：用户身份由 Cloudflare Access 提供；容器里的 provider 也要调 `/v1/*`。

## 决策

1. **浏览器**：Worker 校验 `Cf-Access-Jwt-Assertion`（团队 JWKS 验签、`aud`、`exp`），并把 `cf-access-authenticated-user-email` 作为用户标识。**不裸信 header**。
2. **容器 provider**：`WorkspaceDO` 启动容器时用 `S2_SERVICE_SECRET` 对用户做 HMAC，签发 `DSH_S2_TOKEN`（`v1.<b64url(user)>.<b64url(mac)>`）；Worker 校验后把 token 里的用户作为 `/v1/*` 的主体。令牌只对 `/v1/*` 有效。
3. 开发环境可用 `x-dev-user` 兜底，仅当 `ACCESS_TEAM`/`ACCESS_AUD` 未配置且没有 `S2_SERVICE_SECRET` 时生效。

## 理由

- 只信任邮件头会让直连 Worker URL（workers.dev / 旁路域名）伪造身份；验签把信任锚在 Access。
- 容器不能走 Access（它是机器），服务令牌是最小权限：只读/写本用户数据。
- 令牌随容器停止作废（不落盘），不需要续期。

## 后果

- 生产必须配置 `ACCESS_TEAM`、`ACCESS_AUD` 与 `S2_SERVICE_SECRET`，否则浏览器请求一律 401（fail closed）。
- JWKS 需要缓存（5 分钟）并对证书轮换失效重取。
