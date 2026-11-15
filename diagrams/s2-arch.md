# S2 架构图（s2-arch.elements.json）

- **分层**：边缘（Browser → Access → Worker → Assets）/ 权威（SessionDO、WorkspaceDO 两个 DO）/ 数据与执行（R2、KV、Container、AI Gateway）。
- **关键节点**：`Worker` 只做三件事——Access JWT 验签（`Cf-Access-Jwt-Assertion`，取 email 主体）、按 Host 取 handle 分流、`/v1/*` 控制面；`SessionDO` 一用户一个，`events(session_id, seq)` 只追加 + `expectedNextSeq` CAS + `writers` 租约（epoch 栅栏）；`WorkspaceDO` 一用户一个，`ctx.container.start` / `setInactivityTimeout(15m)` / `getTcpPort(8080).fetch`（HTTP + WS 原样反代，不碰事件）。
- **数据流（正向）**：Browser → Access → Worker →（host）WorkspaceDO → Container(`dsh --profile web`)；静态资源 Worker → Assets。
- **数据流（写回）**：Container 侧 provider 走 `/v1`（虚线，橙）→ Worker → SessionDO（events）/ R2（blobs、spill、工作区备份）/ KV（settings、credentials）。
- **鉴权标注**：容器侧 `/v1` 带 `DSH_S2_TOKEN`（HMAC，按容器签发，随容器停止作废），Worker 校验后映射回用户；浏览器侧只认 Access JWT。
- **出网**：模型调用走 AI Gateway（`egress via Worker`，W4 收紧白名单后容器 `enableInternet=false`，key 不进容器）。
- **不变量**：事件单写者只追加；容器可丢、历史在 DO；一租户一容器；未认证一律 401（fail closed）。
- 元素 28 个（2 cameraUpdate + 10 矩形 + 10 箭头 + 6 文字），标注文件：`s2-arch.elements.json`。
