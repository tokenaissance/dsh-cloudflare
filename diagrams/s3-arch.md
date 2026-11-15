# S3 目标架构图（ExecArm 终态 · Gated）· 设计说明

- **产物**：`s3-arch.elements.json`，26 个元素（2×cameraUpdate 均 4:3、9 矩形、9 箭头、6 文字），坐标域 1200×900；id 唯一、矩形不重叠、文字不压框、无 CJK/非 ASCII（脚本校验通过）。
- **四层结构**（自上而下）：入口带（Browser → Worker: Access/routing → Assets: SPA + /plugins/*）→ 控制面 **DO Kernel**（每 session 一个：session/agent-loop/tools/llm/approval/compaction，持久层是同库 events 表 SQLite，alarm 做恢复/租约）→ 执行面 **DO ExecArm**（每 user 一个：WS upgrade、port proxy、容器生命周期）→ **Container helper**（fs.*/proc.*/pty.*、sandbox.confine 一律 fail-closed、/workspace 临时盘）。
- **右列旁挂**：R2（附件/spill/工作区快照）、KV/Secrets（设置/凭据）、AI Gateway（模型）——三条边都从 Kernel 出发，强调"持久面与凭据不落容器、模型调用不发自容器"。
- **两条 WS 的画法**：Kernel 与 ExecArm 之间只有两条出站连接；control WS 实线（JSON-RPC，requestId/deadlineMs/cancel），data WS 虚线且双向箭头（二进制帧，stdout/stderr/control/terminal/fs 同连接多 channel 复用）。标题旁的注记写明"每请求 6 条出站连接"这个上限来源。
- **exec 的边界**：ExecArm→Container 只画一条 `exec (start helper)` 短箭头——容器 exec 只用来启动 helper，程序 stdio 绝不当控制通道；这正是 PTC 需要、而 container.exec 给不了的那条独立控制通道（E2B 删除的第一死因）。
- **容器易失性**：容器框内直接写 `/workspace: ephemeral disk`，并在注记里说明停止即丢、持久化靠 Kernel 的 R2 快照，避免把"容器盘"误读成工作区真相。
- **底部四条注记**：① 只两条 WS；② Kernel 不持久化 ExecArm 句柄（新 epoch 旧 id → UNKNOWN_HANDLE，重新 spawn）；③ Gate 0 门禁（54.9% 工具墙钟 / 0% 无 exec 会话 → 不排期）；④ 无 host 路径映射、confine fail-closed。
- **未画的取舍**：审批流、PTY 通道、快照/驱逐细节和帧头字段都留给了时序图与 `docs/execarm-protocol.md`，画进架构图会压掉"控制面/执行面/容器"三层的主结构。
