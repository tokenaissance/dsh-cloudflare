# 术语表：S1/S2/S3、V1/V2、W0–W5、P1/P2/P3

这套文档里有四条编号线，含义不同，别混用。

## 1. 架构阶段 S1 / S2 / S3（"东西放在哪"）

| 术语 | 含义 | 状态 |
|---|---|---|
| **S1** | 单机/本地：容器盘即持久，等价于今天的本地 `dsh` | 历史基线 |
| **S2** | 容器里跑**完整** `dsh --profile web`；持久面外置：会话事件 → DO SQLite，附件/spill → R2，设置/凭据 → KV/Secrets | **当前实现** |
| **S3** | 内核（agent-loop/session/tools/llm）进 DO；容器只留 ExecArm helper（fs/proc/pty） | 设计稿，**不排期**（Gate 0 未过） |

判断依据：**"谁持有会话状态"**。S2 是容器里的 dsh 持有、写 DO；S3 是 DO 里的 kernel 持有。

## 2. 产品版本 V1 / V2（"给用户什么"）

| 术语 | 含义 |
|---|---|
| **V1** | 首个可用产品：单用户单容器、Access 登录、DSH SPA、无账户/计费/控制台；对应里程碑 W0–W4 |
| **V2** | 产品化：账户/计费/控制台、多租户、配额；见 [`v2-plan.md`](v2-plan.md)。是否上 S3 取决于 Gate 0/1 复测 |

V1/V2 是**发布范围**，与 S2/S3 正交：V1 用 S2；V2 大概率仍用 S2，S3 只是备选。

## 3. 里程碑 W0–W5（V1 内部的落地顺序）

| 里程碑 | 内容 |
|---|---|
| W0 | Worker + SessionDO + WorkspaceDO + 容器镜像 |
| W1 | 容器反代 + Access 登录（浏览器能看到 DSH SPA） |
| W2 | `$DSH_HOME`/工作区 → R2 备份/恢复 |
| W3 | provider 接上（影子写 → 切主） |
| W4 | 出网代理 + 密钥注入 |
| W5 | 账户/计费/控制台（V2） |

## 4. 存储落法 L1 / L2 / L3（`docs/dsh-cloudflare.md` §6）

旧调研文档用 S1/S2/S3 指"`$DSH_HOME` 怎么落盘"，为避免与架构阶段冲突，已改称 **L1/L2/L3**（layout）：

| 旧名 | 新名 | 做法 | 与现状关系 |
|---|---|---|---|
| S1 | **L1** | R2 同步 + 按需拉回 | ≈ 现行 W2（工作区/`$DSH_HOME` 备份） |
| S2 | **L2** | `snapshotContainer()` + `start({containerSnapshot})` | **弃用**（public beta、30 天 TTL、仅 `durable_object`） |
| S3 | **L3** | 换 `sessionPersistence` 后端写 DO SQLite | **≈ 现行 S2**（持久面外置） |

> 另：`docs/dsh-cloudflare.md` §10 的 **P1–P4** 是"时间盒排期阶段"（P1 整机托管、P2 home 耐久、P3 出网、P4 规模化），与 L1–L3 也无关。

## 5. 小写 v1 / v2 的局部用法

在具体决策里还会看到 "v1 只读 / v2 可写"（如 profile 配置）、"v1 不做运行时装插件"——这里的 v1/v2 指**该能力的迭代**，不是产品版本。读到小写时按上下文理解为"当前版本 / 下一版本"。
