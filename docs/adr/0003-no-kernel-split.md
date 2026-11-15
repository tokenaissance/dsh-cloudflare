# ADR-0003：不拆 DSH 内核（S3 不排期）

- 状态：Accepted（2026-11-15）
- 上下文：S3 方案（内核进 DO + ExecArm）成本 15–22 人周。

## 决策

1. 生产形态停在 **S2**：容器里跑完整 `dsh --profile web`，只把持久面（会话事件 → DO SQLite、附件/spill → R2、设置/凭据 → KV/Secrets）搬出容器。
2. **S3 不排期**：不把 agent-loop/session/tools/llm 搬进 DO，不实现 ExecArm。
3. 重启条件（任一命中才重开）：
   - 目标用户群重测命中 Gate 0：无工具会话 > 50% 或工具占比 < 30%；
   - Gate 1 跑满 4 周后，容器驱逐/首屏仍是用户可见主因；
   - 成本结构反转：容器常驻成本 > DO + RPC 成本；
   - 上游 `sessionPersistence.read` 提供流式接口（解掉 DO 128 MB 阻塞）。

## 证据

- Gate 0 实测：166 个真实会话，工具占墙钟 54.9%，无工具会话 0%（`docs/gate0-measurements.md`）。
- S3 需静态打包 + 放弃运行时装插件；`docs/execarm-protocol.md` 只是设计稿。

## 后果

- 保留运行时装插件、HMR、PTY、LSP 能力。
- S2 的持久层就是未来 S3 的地基，不浪费。
