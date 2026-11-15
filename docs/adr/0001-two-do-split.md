# ADR-0001：一个用户两个 Durable Object（SessionDO + WorkspaceDO）

- 状态：Accepted（2026-11-15）
- 上下文：S2 需要把会话事件放到 DO，同时容器生命周期要独立管理。

## 决策

每个用户两个 DO：

1. `SessionDO`（`sessions:<user>`）：会话事件表（SQLite）、`expectedNextSeq` CAS、单写者租约；**永不唤醒容器**。
2. `WorkspaceDO`（`ws:<handle>`）：持有唯一容器，负责 start / `setInactivityTimeout` / `getTcpPort(8080).fetch`（HTTP + WS）。

## 理由

- **生命周期不同**：事件要长期存在、随时可读；容器可停、可被驱逐。合在一个 DO 里，读历史会拖住容器回收。
- **失败域不同**：容器启动失败不应让会话事件不可读；事件表故障不应杀掉容器。
- **单写者语义**：`SessionDO` 是唯一写入方，租约与 epoch 都在它内部；容器侧只是客户端。
- **计费/配额可分开**：`SessionDO` 常驻便宜，`WorkspaceDO` 按活跃计。

## 后果

- 多一跳 RPC（provider → Worker → `SessionDO`），每 turn 数十次 append，可接受。
- 需要在 Worker 上按 host 分流：`<handle>.*` → `WorkspaceDO`，`/v1/*` → `SessionDO`/R2/KV。
- 回滚简单：两者共享同一 R2/DO 命名空间，切回旧实现仍可读。
