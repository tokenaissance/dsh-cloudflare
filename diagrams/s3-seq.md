# S3 时序交互图（一个带工具的 turn）· 设计说明

- **产物**：`s3-seq.elements.json`，35 个元素（2×cameraUpdate 均 4:3、8 矩形含 events 表小框、19 箭头 = 7 条生命线 + 12 条消息、6 文字），1200×900，id 唯一、文字不压框/不压生命线、纯 ASCII（脚本校验通过）。
- **参与者 7 列**：Browser、Worker、Kernel(DO)、ExecArm(DO)、Container helper、R2、AI Gateway。前六个是协议里的角色；AI Gateway 只作模型调用终点，画在最右以免打断"Kernel→ExecArm"这条主链。
- **第 1–3 步（推理面）**：Browser 经 Worker 把 prompt 送到 Kernel（WS），Worker 只做身份/路由，Kernel 用 `stub.fetch` 进 DO；Kernel 向 AI Gateway 发流式模型调用，token 回流后决定调用 `proc.spawn`。
- **第 4–5 步（控制面）**：`proc.spawn{requestId}` 走 control WS（JSON-RPC，带 requestId 幂等键）；ExecArm 冷启或复用容器 helper——启动只发生一次，重复 requestId 返回缓存结果。
- **第 6–7 步（数据面）**：容器把 stdout/stderr/pty 写进同一条 data WS 的帧（每帧带 channel+seq，每通道独立信用窗口，窗口不互借贷）；ExecArm 出有界尾部 + spill，Kernel 收 `result` 与退出码。
- **第 7 步（持久面）**：每个工具调用/结果由 Kernel 追加到同一 DO 的 events 表（图中间右侧小框，S2 的持久层），不依赖容器盘。
- **取消分支（橙虚线）**：`cancel{id}` → helper 对受管进程组 TERM→KILL；已进入执行期的副作用不回滚，结果标 `OUTCOME_UNKNOWN`，"取消后一定清理干净"只在观察到 `proc.wait` 成功后才成立。
- **断连/失联（灰虚线，最下方一条）**：ExecArm/容器被杀或控制 WS 断 → 句柄作废、`CONNECTION_LOST`、**不重放**；新实例上旧 id 为 `UNKNOWN_HANDLE`，Kernel 重新 spawn。控制 WS 一断就没有取消通道，只能靠租约清理。
- **结束**：一个 step 收尾后 Kernel 继续下一 step（模型流继续），容器按需保留 warm 或停止；保留/停止不影响会话事件，只影响下一次 spawn 的冷启动。
