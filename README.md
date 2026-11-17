# DSH on Cloudflare

把 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（下称 DSH）拆成**控制面 / 执行面 / 静态面**，再落到 Cloudflare（Workers + Durable Objects + Containers）的研究与设计稿。

> **状态**：研究为主；`s2/` 下是 S2 运行时骨架（接口 + TODO，未编译、未部署），其余仍只有结论与方案。基线 DSH `0.2.2-alpha.2`（git `5bda6f45`）；Cloudflare 侧事实抓取自 2026-11 官方文档，逐条标注了「直证 / 自述 / 推断 / 未核实」。

![architecture](docs/dsh-cloudflare.arch.png)

*可编辑源：[diagrams/dsh-cloudflare.excalidraw](diagrams/dsh-cloudflare.excalidraw) ｜ 在线场景 <https://app.excalidraw.com/s/9Zq6XgRe98z/48CDWwW7yTR>*

## TL;DR

1. **DSH 的 loop 不能住进 Durable Object。** 它是一个 Node ≥24.9 进程：Cordis 插件树从 `$DSH_HOME/profiles/*/node_modules` 动态 import、`node:http` 监听、WebSocket `/api/remote.mux`、JSONL 会话日志 + `flock(2)` 单写者租约、`node-pty`/Landlock 原生件、pnpm 装插件。Workers 的 `node:fs` 是内存 VFS，`node:child_process`/`node:sqlite`/`node:worker_threads` 是非功能 stub。
2. **但内核与 OS 之间只隔着一层 provider。** 一个 web 形态的 dsh 是 192 行插件的组合：host 侧 131 行里 **95 行（72.5%）直接平台无关**（agent-loop 的依赖闭包只有 5 个包、0 个平台绑定）；平台绑定的 36 行几乎全是 provider 或宿主载体。
3. **所以不要重写 DSH，给它加一个 `workerd` bundle**，把 Cloudflare 写成它的**第三个执行世界**（第一个 local，第二个 SSH；E2B 那套被上游删了，删的理由正好是这次的验收清单）。
4. **目标形态**：Worker（身份 / `/api` 信封 / WS mux / 静态资产）→ **DO Kernel**（agent plane + 会话事件表 SQLite + KV）→ **DO ExecArm + Container**（`fs` · `spawn` · `pty`）→ R2 / AI Gateway → DeepSeek API。
5. **落地路线**：S1 整机托管（约 1 周）→ **S2 日志出容器（约 1–1.5 人月，甜点）** → S3 内核进 DO（约 15–22 人周，按两个 Gate 决定值不值得）。

## 目录

| 路径 | 内容 |
|---|---|
| [docs/dsh-cloudflare.md](docs/dsh-cloudflare.md) | 方案调研：四种拓扑（runner / 整机托管 / 内核进 DO / 纯 Worker）、Cloudflare 硬约束、组件映射、`$DSH_HOME` 持久化三选、成本账、分阶段验收、与同类控制面实现的借与不借 |
| [docs/dsh-module-split.md](docs/dsh-module-split.md) | 模块切分与解耦：192 行插件 → 三面、36 行逐条处置、三个机制性阻塞、新 profile 草图、工期与决策门 |
| [docs/dsh-cloudflare.arch.png](docs/dsh-cloudflare.arch.png) | 架构图（上：目标架构；中：切分；下：路线） |
| [diagrams/dsh-cloudflare.excalidraw](diagrams/dsh-cloudflare.excalidraw) | 架构图的可编辑源 |
| [s2/](s2/) | S2 运行时骨架：会话持久/存储/凭据/附件/spill 的 DO/R2/KV provider 包 + Worker/DO 的 SessionDO 事件表（pnpm workspace，未编译） |
| [NOTES.md](NOTES.md) | **继续设计的入口**：已定决策、未决问题、下一步该产出的四份东西 |
| [docs/gate0-measurements.md](docs/gate0-measurements.md) | Gate 0 实测：166 个真实会话里工具执行占墙钟 54.9%，模块切分 §7 的两条 S3 判据都未命中 |
| [docs/execarm-protocol.md](docs/execarm-protocol.md) | ExecArm 协议设计稿：Kernel（DO）⇄ 执行臂（Container）的传输、帧格式、方法表与验收清单 |
| [docs/do-sqlite-schema.md](docs/do-sqlite-schema.md) | DO SQLite 会话事件表 schema、代号/租约与迁移（S2 实现级设计稿） |
| [docs/cloudflare-facts-2026-11.md](docs/cloudflare-facts-2026-11.md) | Cloudflare 事实复核（2026-11-15）：73 条断言的 ✅/🔄/❓ 判定、19 页官方来源、与本仓库设计文档的差异表 |

## 怎么继续（在另一台机器的 DSH 里）

```sh
git clone git@github.com:tokenaissance/dsh-cloudflare.git
cd dsh-cloudflare
```

然后在 DSH 里让它读 `NOTES.md` 与 `docs/` 两份调研，从「未决问题」接着做。文档里的 `packages/...`、`vendor/...` 行号都是对 **DSH `5bda6f45`** 的引用，换版本后需要重新核对。

## 结论速查

| 判断 | 依据 |
|---|---|
| Cloudflare Container 是唯一能跑完整 dsh 的地方 | Node 进程 + 子进程 + PTY + 原生 addon + 可写盘 |
| Workers/DO 能承接的是前门与账本 | `stub.fetch(request)`、`getTcpPort(8080).fetch()`（连 WS upgrade 都能保留） |
| 会话日志必须离开容器，否则容器不可丢 | 容器盘临时、快照 beta/30 天/只存文件系统 |
| 不能把 `$DSH_HOME` 放 R2-FUSE | 会话目录靠内核 `flock` 租约 + 原子改名 + 代号发布 |
| 全拆的代价 | ~4–6k 行、15–22 人周；并且永久放弃「运行时装插件」 |

## 边界

- 本文档集不含任何生产凭据、不含部署脚本；所有 Cloudflare 数字附了官方文档出处，所有 DSH 结论附了源码路径。
- 未实测项集中在 `docs/dsh-cloudflare.md` §11：容器内 dsh 启动耗时/内存/镜像体积、VM 内 bwrap/Landlock 是否可用、`exec` 是否依赖镜像内的 `sandbox-shim`、WS 长连接的实际行为与费用、快照恢复后的写入性能。

## Deploy on your own Cloudflare

This repository is the open-source, self-hosted path: the runtime plus the
Cloudflare Access application variant, without any third-party SaaS boilerplate code. You can
deploy it to your own Cloudflare account and put Cloudflare Access in front
of it.

Public deployments should display the "Powered by Tokenaissance LLC" badge in
the site footer, as described in [TRADEMARK.md](TRADEMARK.md):

```html
<a href="https://tokenaissance.com" rel="noopener">
  <img src="https://tokenaissance.com/badge/powered-by.svg"
       alt="Powered by Tokenaissance LLC" height="24">
</a>
```

## License

- **Code**: [MIT](LICENSE) — `Copyright (c) 2026 Tokenaissance LLC`.
- **Attribution and brand policy**: [NOTICE](NOTICE) and
  [TRADEMARK.md](TRADEMARK.md).
- The MIT License grants copyright permissions only; it does not grant
  trademark rights. The badge request in TRADEMARK.md is a brand policy, not
  a condition of the MIT License.
- This repository contains no third-party SaaS boilerplate code. DSH (DeepSeek Harness)
  is a third-party dependency under the MIT License; see [NOTICE](NOTICE).

<!-- TODO(legal): replace with the verified legal name -->
