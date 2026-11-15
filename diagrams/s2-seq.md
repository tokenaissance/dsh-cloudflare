# S2 时序图（s2-seq.elements.json）

- **参与者（8 条生命线）**：Browser、Access (JWT)、Worker、WorkspaceDO、Container (dsh)、SessionDO、R2 / KV、AI Gateway。
- **消息顺序**：1 Browser→Access `HTTPS + cookie`；2 Access→Worker `JWT ok (email)`；3 Worker→WorkspaceDO `route by host`；4 WorkspaceDO→Container `start if cold` + `getTcpPort(8080).fetch`（含 WS upgrade，空闲计时由 `setInactivityTimeout(15m)` 兜住）。
- **容器内一个 turn**：5 Container→AI Gateway `model (egress)`（经 Worker 出网，key 不进容器）；6 Container→Worker `append (token)`（`/v1/sessions/:id/events`，带 `DSH_S2_TOKEN`）。
- **事件写入**：7 Worker→SessionDO `expectedNextSeq CAS` + `append 4MiB / 2000 ev`（上限：4 MiB / 2000 条/批，blob 25 MiB）；8 SessionDO→Worker `nextSeq + receipt`。
- **失败分支（虚线橙）**：9 `409 seq-conflict` —— CAS 失败不落库，provider 重新 read 取 `nextSeq` 后重投（at-least-once + `append_receipts` 去重），异常则 `SessionAlreadyOwnedError`。
- **附件/凭据**：10 Container→Worker `blobs / creds`（`/v1/blobs`、`/v1/credentials`）；11 Worker→R2/KV `R2 put / KV get`。
- **驱逐/重启（虚线橙）**：12 WorkspaceDO→Container `evict / restart` + `replay events` —— 容器丢进程态（PTY、在跑的 turn），历史从 SessionDO 重放；UI 需如实提示。
- **结束语义**：WS/HTTP 活跃即保活；`setInactivityTimeout(15m)` 无请求即停容器，租约随容器停止作废。
- 元素 34 个（2 cameraUpdate + 8 头 + 8 生命线 + 12 消息箭头 + 4 文字），标注文件：`s2-seq.elements.json`。
