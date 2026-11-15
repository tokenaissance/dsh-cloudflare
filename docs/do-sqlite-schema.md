# Durable Object SQLite 持久层：schema、代号与迁移

> **定位**：`NOTES.md` §3 的第二份产物，S2（「只把持久面搬出容器」）的实现级设计稿。只定库表、语义与迁移步骤，不写代码；接口名、事件形状、迁移规则都对得上源码。
> **基线**：DSH `0.2.2-rc.3`（`39163dd3`，2026-11-13）。仓库文档基线是 `0.2.2-alpha.2 @ 5bda6f45`；两版有出入处正文标「rc.3 差异」。
> **记号**：✅ 直证（源码/官方文档）｜📄 自述｜⚠️ 推断（未实测）｜❓ 未核实（需在目标 runtime 做实验）。

## 目录

| # | 节 | 内容 |
|---|---|---|
| 1 | [结论](#1-结论) | 五条判断 |
| 2 | [目标与不变量](#2-目标与不变量) | G1–G5 / INV1–INV6 |
| 3 | [Schema](#3-schemaddl列与索引) | 库边界、DDL、JSON 存法 |
| 4 | [`SessionHandle` 映射](#4-sessionhandle-映射) | read/append/flush/close |
| 5 | [代号、revision、租约](#5-代号revision-与写者租约) | 迁移发布、栅栏、崩溃一致性 |
| 6 | [导出与兼容](#6-导出与读侧兼容) | 规范 JSONL、zstd、读侧 |
| 7 | [容量与保留](#7-容量与保留) | 10 GB、R2 溢出、归档 |
| 8 | [查询投影](#8-查询投影) | 列表/标题/搜索 |
| 9 | [迁移与回滚](#9-迁移路径切换与回滚) | S1→S2、切换、dump |
| 10 | [差异表与未决](#10-差异表与未决问题) | 15 条差异、12 个未决 |
| 11 | [引用](#11-引用与版本) | 源码位置 |

---

## 1. 结论

1. **事件表就是日志本身。** 一个 DO 一个库：`sessions`（头 + 写游标）、`events(session_id, seq)`（规范 JSON 原样）、`event_docs`/`projections`（派生可重建）、`meta`（版本与化身）。`events` 以 `(session_id, seq)` 聚簇，读是范围扫。✅ `SessionEvent` 是 lossless JSON（`core/session/src/types.ts:506`）；`storage-contract.ts` 只校验不重编码。
2. **`flock` 换成「epoch 栅栏 + CAS」。** DO 本身串行 📄，但 S2 的写者在容器里，会死、会僵、会重投。`writers(session_id, holder, epoch, expires_at)` + `append(epoch, expected_next_seq)`：**租约可过期（与 JSONL 相反），因为栅栏让僵尸写者写不进任何东西**。这正是 `SessionOwnershipLostError` 被声明却「shipped backends never throw it yet」的位置 ✅。
3. **格式代号只存在数据里。** `sessions.format_version` = 写入这批事件时的逻辑代号（当前 **4** ✅）；迁移 = 整会话换字节，**一个事务**改 `events` 行 + `sessions` 行 + revision。JSONL 的「暂存→复验→`link()` 独占→改名」退化为一次 `BEGIN IMMEDIATE … COMMIT`。
4. **不迁移的东西不发布。** 历史会话在库里是 `migration-required`；大会话的迁移**不在 DO 里跑**（30 s CPU / 128 MB vs 116 MB 日志流式一遍 ⚠️），回容器跑流式链再分批 import。
5. **仓库文档「导出依赖 JSONL 物理形态」在 rc.3 已不成立**（rc.3 差异）：`session-log-export` 通过 `open(id,'read')` 读事件、自己序列化规范 JSONL，源码注释原话「so every backend (JSONL, SQLite, future) exports identically」✅。DO 后端不必为导出维持文件；字节兼容只由 `SESSION_FORMAT_VERSION` 决定。

## 2. 目标与不变量

| 目标 | 判据 |
|---|---|
| G1 容器可丢 | SIGKILL / 驱逐 / 换镜像后新实例接着写，不依赖容器盘 |
| G2 历史免唤醒 | 列表 / 标题 / 搜索 / 下载只碰 DO，不起容器 |
| G3 一次迁移只做一次 | 冷启动、格式升级、schema 升级都不产生第二份可写真相 |
| G4 可回滚 | 任一阶段可退回「JSONL 在容器盘/R2」且历史不丢 |
| G5 跟随成本低 | 只加一个 provider + 一个迁移作业；不改 seam、不改 `session-query`/`session-log-export` |

- **INV1 只追加**：`events` 永不 UPDATE 内容，只 INSERT；例外只有迁移整会话替换（§5 迁移发布）与归档删除（§7）。`seq` 从 0 稠密，`sessions.next_seq` 恒等于事件数。
- **INV2 事件序 = 提交序**：批要么整批可见要么整批不可见；批内 `seq` 必须=`next_seq, +1, …`。靠 `UPDATE sessions SET next_seq=? WHERE id=? AND next_seq=?` + 同事务 INSERT。✅ 契约同源 `assertContiguous`。
- **INV3 头不可变**：`SessionHeader` 只在 `create` 写一次；`revision`/`next_seq`/`title` 是存储游标，不属于头。
- **INV4 读只见合法前缀**：JSONL 的「撕裂尾巴截断」（`truncateTornTail`）在 SQLite 里不存在，事务已经保证。
- **INV5 派生可重建**：`event_docs`/`projections`/`title` 都能从 `events` 重算，删掉不影响 resume。✅ 同源「A row is never wrong, only possibly stale」（`session-projection-cache/src/spec.ts`）。
- **INV6 导出字节确定**：头行 + 每事件一行，规则固定在 `serializeSessionLog`，与后端无关 ✅。

## 3. Schema：DDL、列与索引

**一 DO 一库**。不做「一会话一 DO」：`list()`/搜索/血缘都跨会话，拆开后每次列表 N 次 RPC，且 DO 之间不能共享事务 ⚠️。三族表的升级语义不同：

| 族 | 表 | 升级方式 |
|---|---|---|
| 规范 | `sessions`、`events`、`append_receipts` | 只前向增量 DDL；破坏性变更走「导出→新对象→切路由」 |
| 派生 | `event_docs`、`event_docs_fts`、`projections`、`q_*` | 版本不符直接 DROP 重建（只 DROP 前缀表） |
| 运行时 | `meta`、`writers`、`migrations` | 代码维护，允许清空运行时行 |

> ⚠️ 今天 `session-query-sqlite` 靠「独立库 + `PRAGMA application_id` + 版本不符 DROP 全部用户表」（`schema.ts`）。**该前提在 DO 里不成立**（一个库混放真相与派生，`application_id` 也可能不可写 ❓），故派生表改 `q_*` 前缀 + `meta.q_schema_version`（§8 合并 session-query-sqlite）。

```sql
CREATE TABLE meta (           -- 版本与化身都在这；启动先读
  key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
-- schema_version / writer_format_version / object_incarnation
-- q_schema_version / mode('shadow'|'authoritative') / created_at
CREATE TABLE sessions (       -- 头（create 后不可变）+ 存储游标 + 派生列
  id               TEXT PRIMARY KEY,
  format_version   INTEGER NOT NULL,              -- 这批事件的逻辑代号 vN，当前 4 ✅
  created_at       INTEGER NOT NULL,
  cwd              TEXT,                          -- 取代 JSONL 的 projectKey 目录分组
  parent_session   TEXT,                          -- 血缘锚点（v3→v4 的父目录事实也由此查）
  is_seeded        INTEGER NOT NULL CHECK (is_seeded IN (0,1)),
  inherited_count  INTEGER NOT NULL DEFAULT 0,    -- 继承前缀，存储元数据，不进事件流
  origin           TEXT, delegation_depth INTEGER NOT NULL DEFAULT 0, agent_preset TEXT,
  incarnation      TEXT NOT NULL,                 -- create 时的 ULID：id 是槽位，不是生命周期
  next_seq         INTEGER NOT NULL DEFAULT 0,    -- == 事件数 == 下一个合法 seq
  revision         INTEGER NOT NULL DEFAULT 0,    -- 日志每变一次 +1（租约变动不算）
  size_bytes       INTEGER NOT NULL DEFAULT 0,    -- Σ body_bytes
  chain_digest     TEXT NOT NULL DEFAULT '',      -- 滚动批摘要（§5 崩溃一致性）
  title TEXT, title_seq INTEGER,                  -- 派生：最新 session/title
  archived_at INTEGER, last_append_at INTEGER) STRICT;
CREATE INDEX sessions_created ON sessions(created_at DESC, id);
CREATE INDEX sessions_cwd     ON sessions(cwd, created_at DESC);
CREATE INDEX sessions_parent  ON sessions(parent_session, created_at);
CREATE TABLE events (         -- 规范事件：body = 整条 SessionEvent 的 JSON
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, type TEXT NOT NULL, time INTEGER NOT NULL,
  body TEXT,                                        -- body_kind='r2' 时为 NULL
  body_kind  TEXT NOT NULL DEFAULT 'inline' CHECK (body_kind IN ('inline','r2')),
  body_bytes INTEGER NOT NULL, body_sha256 TEXT NOT NULL,
  blob_key   TEXT,                                  -- 溢出到 R2 的键
  PRIMARY KEY (session_id, seq),
  CHECK ((body_kind='inline') = (body IS NOT NULL)),
  CHECK ((body_kind='r2')     = (blob_key IS NOT NULL))
) STRICT, WITHOUT ROWID;
CREATE TABLE append_receipts (   -- 跨 RPC at-least-once 的去重（§4 append）
  session_id TEXT NOT NULL, first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL,
  batch_sha256 TEXT NOT NULL, committed_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, first_seq)) STRICT, WITHOUT ROWID;
CREATE TABLE writers (           -- 租约 + epoch 栅栏（§5 租约）
  session_id TEXT PRIMARY KEY, holder TEXT NOT NULL, epoch INTEGER NOT NULL,
  claimed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE migrations (        -- 大会话迁移的游标（迁移本身在容器里跑）
  session_id TEXT PRIMARY KEY, from_version INTEGER NOT NULL, to_version INTEGER NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('pending','importing','publishing')),
  imported_seq INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE event_docs (        -- 派生：搜索文档（§8）
  session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, time INTEGER NOT NULL,
  surface TEXT NOT NULL CHECK (surface IN ('current','shadowed','log-only')),
  text TEXT NOT NULL, PRIMARY KEY (session_id, seq)) STRICT, WITHOUT ROWID;
CREATE INDEX event_docs_type    ON event_docs(session_id, type, seq);
CREATE INDEX event_docs_surface ON event_docs(session_id, surface, seq);
CREATE VIRTUAL TABLE event_docs_fts USING fts5(   -- ❓ FTS5 是否编入目标 runtime
  text, session_id UNINDEXED, seq UNINDEXED, type UNINDEXED,
  time UNINDEXED, surface UNINDEXED, tokenize='unicode61');
CREATE TABLE projections (       -- 形状照抄 checkpoint，含「生命周期身份」
  session_id TEXT NOT NULL, key TEXT NOT NULL, ver INTEGER NOT NULL,
  seq INTEGER NOT NULL,                              -- -1 = 空日志
  val TEXT NOT NULL,                                 -- JSON
  format_version INTEGER NOT NULL, created_at INTEGER NOT NULL, cwd TEXT,
  is_seeded INTEGER NOT NULL, inherited_count INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, key)) STRICT, WITHOUT ROWID;
```

> ❓ `STRICT`/`WITHOUT ROWID`/部分索引/外键在 DO SQLite 的可用性要各跑一条 DDL 确认（D1 经验是都在，但 DO 是独立实现）。若 `STRICT` 被拒则去掉，亲和性仍在。

**事件 JSON 原样存 vs 列展开**：采用「整条 body + 只冗余 `type`/`time`」。

| 方案 | 好处 | 代价 |
|---|---|---|
| A 整条 JSON | 导出逐字节可比；插件/未知字段自动保真；后端不理解事件形状 | 查询要派生列或 `json_extract` |
| B 列展开 | 过滤快 | 上游每加类型/字段就要改 DDL + 回填；`AssistantStreamRecord` 是嵌套数组，展开无意义；未知事件只能丢弃 |
| C A + 少量提取列 | 覆盖 90% 过滤，不承担「理解事件」的责任 | 提取列可随时重建 |

理由：`SessionEventMap` 是合并可扩展的（插件 `declare module` ✅），后端一旦理解事件形状就锁死插件面；`turn`/`step` 也不提取（用 `json_extract` 或派生表）。代价是每条事件重复 40–60 B 的包络，7 万事件约 +3 MB，可接受。

**体积预算**：`events` 只有聚簇主键、无二级索引；`event_docs` 约为 body 的 50–100%，FTS 再 +30–60% ⚠️。规划**单对象 ≤ 6 GB**（10 GB 上限的 60%，留 WAL、碎片与归档作业）。

## 4. `SessionHandle` 映射

| 契约方法 | DO 实现 | 注意 |
|---|---|---|
| `create` | 单事务 INSERT；PK 冲突 → `SessionAlreadyExistsError` | **rc.3 差异**：JSONL 有「已创建未物化」的进程内幽灵会话；DO 里 create 即持久（Visibility 段把推迟物化定义为纯优化，故允许；但「崩溃前未物化的会话从未存在」在 DO 不成立，属**有意差异**），代价是崩溃前的空会话也会出现在 `list()` |
| `open(id,'read')` | SELECT + 格式判定；不碰 `writers` | 可与写者并存 ✅ |
| `open(id,'write')` | 事务内 `epoch+1` 抢占；未过期租约 → `SessionAlreadyOwnedError` | 过期即可抢（§5 租约） |
| `read(offset,length)` | `WHERE session_id=? AND seq BETWEEN ? AND ?` → parse → `{eventState:'exclusive', events}` | 契约无流式（未决 3） |
| `append(events)` | 单事务：CAS `next_seq` → INSERT → 更新 `revision/size/chain/title` → 回执 | 即时持久（§4 append） |
| `flush` | 空屏障（append 已持久）；仍须验租约 | 见下文 flush/close |
| `close` | 释放 `writers` 行或让租约过期；幂等 | 读句柄只释放内存 |
| `stat` | `{header, revision, eventCount, sizeBytes, location:{kind:'do-sqlite', path:'do://<obj>/<id>'}}` | `SessionLocation.kind` 是 `string` ✅，无需上游改类型 |
| `list` | `SELECT … FROM sessions ORDER BY created_at DESC` | 行小，全表可接受；分页在上层 |

**`read` 分页而非流式**：服务端不设隐藏上限（`length` 省略 = 读到尾，否则 `cold-read`/export/restore 会静默截断 ⚠️）。S2 的 provider 在容器里，内部按 2000 事件 / 2 MiB 轮询拼装，**DO 不做 JSON 解析**（S2 省 CPU 的关键）。S3 provider 进 DO 后，`read(0)` 读数亿字节会撞 128 MB（未决 3）。`eventState`：新解析数组 = `exclusive`；若加读缓存，必须深冻结后报 `shared-frozen` ✅。

**`append`：CAS + 幂等回执**。跨 RPC 是 at-least-once（响应可能丢在提交之后 ⚠️）：

```text
BEGIN IMMEDIATE
  UPDATE sessions SET next_seq=?, revision=revision+1, size_bytes=size_bytes+?, chain_digest=?
    WHERE id=? AND next_seq=?                      -- 0 行受影响时：
  -- (a) 回执里有 (session, expected_next_seq) 且摘要相同 → 重复投递，返回成功
  -- (b) epoch 不匹配 → SessionOwnershipLostError（僵尸写者，不重试）
  -- (c) 否则 → 序号冲突（调用方读了旧游标）
  INSERT INTO events …（整批）;  INSERT INTO append_receipts …
  UPDATE sessions SET title=?, title_seq=?        -- 仅当批内含 session/title
  INSERT INTO event_docs …                        -- S2 由调用方带上 docs
COMMIT
```

批大小 ≤ 256 事件 / ≤ 1 MiB（上游节奏是每 step 一批，`session-checkpoint-policy` 在模型请求前、顶级工具派发前、step 结束后各 flush ✅，批天然不大；❓ 需实测单事务语句数上限）。回执每会话留最近 64 条，更老的重放按序号冲突拒绝（正确，需调用方重读）。**S2 的 `docs` 旁路**：`extractSessionEventText` + `foldSurface` 都是纯 JS ✅，在容器里算，随批传给 DO，DO 只 INSERT；S3 再移进 DO。

**`flush`/`close`**：JSONL 的 append 是 write-behind（`LIVE_WRITE_BATCH_MAX_DELAY_MS=200` ✅），flush 才是 fsync + 物化；DO 里 append 已落盘，flush 退化为「确认没有未提交批」，契约允许（"a backend whose append already persists … treats this as materialize-if-needed"），对上游是纯加速：每 turn 的 3–5 次 flush 从等 fsync 变成一次空 RPC。但租约丢失时必须让 flush 失败，否则调用方以为已持久。`close` 释放租约；崩溃时靠 `expires_at` 自然过期。

## 5. 代号、revision 与写者租约

**两层「版本」不要混**：`meta.schema_version` 是我们自己的 DDL 版本（只前向；破坏性变更走对象级蓝绿）；`sessions.format_version` 是 DSH 的**会话格式代号** vN（`SESSION_FORMAT_VERSION=4` ✅，链路 v0→v1→v2→v3→v4 各有独立包 ✅）。同一会话的所有事件必须同一代号，绝不混代。JSONL 里代号兼任文件名（`session.v4.jsonl[.zst]` ✅ `session-format/src/filename.ts`）；DO 里它只是列，导出时再映射。

**格式迁移在 DO 里怎么发布**：

| JSONL 步骤 | DO 等价物 |
|---|---|
| `link()` 独占创建（EEXIST） | 单写者 + `UPDATE … WHERE next_seq=?` 的 CAS |
| 暂存文件 + 独立 worker 复验 | `migrations` 行 + 分块 import / 影子行 |
| 原子改名 | 同事务：`DELETE events WHERE session_id=?` → 插新行 → `UPDATE sessions SET format_version=?, next_seq=?, revision=revision+1, chain_digest=?` |
| 赢家字节校验 | 迁移输出与 `batch_sha256` 链比对 |
| 源侧并发变更检测 | 迁移期间 `open(write)` 被拒（`phase` 非空），写者插不进来 |

**必须整会话一个事务**：v1→v2 会把 9.14M 展开事件折成 72,784 个 ✅（`.../2026-08-31-released-session-format-migrations.md`），`seq` 全量重排；跨会话的全局表无法原地换代号，所以按会话换是唯一安全单位。❓ 单事务上万行/几十 MB 是否可行需实测；不可行时正确退路是**大会话只发布容器侧导出的 JSONL 目录**（双形态共存），而不是半步 swap。

**迁移在哪里跑**：≤ 8 MiB / 2 万事件 → DO 请求内同步跑（链式 stage 是纯 JS，只用 `node:path`/`node:crypto`/`node:util`，workerd 的 `nodejs_compat` 都有 ✅），一个事务发布。更大 → 回容器用 `readDecodedJsonlSource` + `session-format-catalog` 的流式链跑，输出规范 JSONL(v4)，按 `(session_id, seq, body_sha256)` 分批 import，`imported_seq` 断点续跑、主键幂等，最后 `phase='publishing'` 一次 swap。⚠️ DO 单线程，堵住迁移就是堵住该用户全部会话。v3→v4 还需**子会话证据**（父目录补全 `subagent/catalog` ✅ `v3-to-v4/README.md#parent-catalog`）：JSONL 靠扫目录 + child-local 容错；DO 直接 `SELECT … FROM sessions WHERE parent_session=?`，**这是相对 JSONL 的优势**。

**revision token**：`${incarnation}:${revision}`。契约要求同实例同 id 内可比、相等 ⇒ 未变、**写权更替不改 revision** ✅（`index.ts` 的 `stat` 注释）；只在日志内容变化时 +1。带 `incarnation` 是因为 **id 是槽位、不是生命周期**；`session-projection-cache` 用 `(formatVersion, createdAt, cwd, isSeeded, inheritedEventCount)` 做同一件事 ✅（`spec.ts:checkpointIdentity` 注释原话 "a session id names a slot, not a lifecycle"），我们把同一组字段放进 `projections`。`session-query-sqlite` 拿 revision 做增量重建 ✅，DO 里 revision 跨重启单调，比 JSONL 的 `dev:ino:mtime` 更可靠。

**租约 = epoch 栅栏**：`open(write)` 事务内查 `writers`，未过期且非我 → `SessionAlreadyOwnedError`；否则 `epoch+1` 并写 TTL。`append` 同时校验 epoch；`heartbeat` 续期。TTL 90 s、心跳 30 s（append/flush 本身就是心跳，显式心跳只保长工具）。**与 JSONL 相反，这里必须过期**：JSONL 拒绝过期因为「僵住写者恢复后 append 会撕裂日志」；DO 里撕裂不可能——`expected_next_seq` 单调，僵尸要么撞序号被拒、要么撞回执被去重。**栅栏强于租约**。这也是 `SessionOwnershipLostError` 的正式用途（句柄永久失去所有权，不重试，close 后重新 open）。

**崩溃一致性**：容器写完前死 → 事务未提交，重试幂等；DO 提交后响应前被驱逐 → 客户端重投撞回执，原样成功；迁移中途死 → `phase`+`imported_seq` 续跑，`format_version` 未变；归档中途死 → 先 R2 后删行，孤儿对象无害。SQLite 无页校验 ❓ → 用 `chain_digest = sha256(chain_prev || batch_sha256)` 做端到端证明（每批一次 sha256，可忽略），导出/resume/镜像对比时各校验一次。

## 6. 导出与读侧兼容

**`session-log-export` 要 JSONL 时**：路径 A（零改动，先用）——rc.3 的 exporter 就是 `open(id,'read')` → `read(0)` → `serializeSessionLog` → 规范 JSONL + 附件进 ZIP ✅，与后端无关是它的设计目标。限制继承自今天：**它把整条日志读成一个字符串**，100 MB 会话本来就吃内存（与后端无关）⚠️。路径 B（新路由，做流式）——`GET /api/sessions/:id/log.jsonl`，DO 侧按 `read(off,2000)` 分页、`ReadableStream` 分块；`SessionLogZipEntry` 已支持 `chunks: AsyncIterable<Uint8Array>` ✅，把 exporter 的根日志换成异步块约 30 行补丁。

**命名**：一律 `session.v${SESSION_FORMAT_VERSION}.jsonl`（`sessionFormatLogFilename(4)` ✅），只用当前代号；历史代号只存在于迁移临时形态，永不出现在导出里。**zstd**：DO 侧不需要（存储是 SQLite 页），ZIP 下载用 DEFLATE（fflate 纯 JS，workerd 可跑 ✅）；要拿回 `.jsonl.zst` 目录形态的（备份/旧工具/回滚演练）走**容器侧导出**，`createZstdCompress` + 校验和帧现成 ✅；workerd 的 zstd 支持 ❓（`node:zlib` 在 Workers 常只有 gzip/deflate），不必强求。

**读侧兼容**：`session-log-export`、`session-query` 引擎（只用 `list/open/read` ✅）零改动；`session-query-sqlite` 必须改（§8 合并 session-query-sqlite）；`dsh` 自身 resume 挂 DO provider 即可；**仓库外工具/旧版 dsh 按目录读**需要镜像或 dump（§9）；v0–v3 历史读必须先迁移（§5 迁移发布）。

**镜像的定位（防双真相）**：若为旧工具保留 JSONL 镜像，规则写死：① 读路径只有 DO，镜像从不被 `open`/resume/`list` 使用；② 镜像写失败不阻塞 turn，只记 `mirror_lag`；③ 镜像可随时由 `do→jsonl` dump 全量重建；④ 切主窗口内镜像必须强一致（每次 flush 后同步写），否则回滚丢数据。

## 7. 容量与保留

| 限制 | 值 | 用法 |
|---|---|---|
| 每对象存储 | **10 GB** ✅（仓库 §3 引官方文档） | 规划占用 ≤ 6 GB |
| CPU/请求 | 30 s（可调 5 min）✅ | append 只做 SQL；**不解析 JSON、不迁移** |
| 内存 | 128 MB ✅ | 每批 ≤ 1 MiB；`read` 分批 |
| 出站连接/请求 | 6 条 ✅ | R2 绑定是否计入 ❓；批量 fetch 并发 ≤ 4 |
| RPC 载荷 | 32 MiB 级 ❓ | 批 1 MiB 远低于它 |

**容量与分片**：中型会话 5–20 MB（7 万事件 × ~200 B），重型 100 MB+（上游实测 116 MB ✅）。按 20 MB 中位数、6 GB 上限 → 单 DO 约 300 个中型会话，一个用户/工作区通常远小于此 ⚠️。超限**不能拆会话**（`seq` 是全局游标），只能归档（下一段）或把新会话路由到新对象（`hash(sessionId) % N`，N 只增，对象表放 KV）。粒度建议：一用户一「会话库对象」；S2 可一 workspace 一对象（与今天 `$DSH_HOME` 一一对应，迁移最省事）。

**大事件 → R2 + 引用**：阈值 `BLOB_THRESHOLD=256 KiB`（可配）。超阈值事件（主因 `tool/result` 大输出、`assistant/message.stream` 长流）：① 先 `PUT r2://blob/<sid>/<seq>-<sha256>`；② 再事务写行 `body=NULL, body_kind='r2', blob_key=…`；③ 读时按需 `GET`（并发 ≤ 4）。**顺序不能反**：先 R2 后 SQL，崩溃只留孤儿对象；反过来会读到悬空引用。派生不受影响（`event_docs` 在写侧用内存里的完整事件算 ✅）。上游 `spill-policy`/`output-retention` 已把超大工具输出换成 spill 引用 ✅，所以这条是兜底。

**保留与归档**：`last_append_at` 超过 90 天（产品定）→ 容器侧导出 `session.v4.jsonl.zst` 到 `r2://archive/<sid>/` → 事务内删 `events`/`event_docs`、`archived_at=…`、`size_bytes=0`，**保留头行**（存在证据 + 血缘锚点）。不做 `VACUUM`（2× 空间 + 长锁 ❓），靠页复用 + 观察 freelist。**附件/spill 不进 DO**：`attachment-r2`（`att/v1/<id>`）、`spill-r2`（`spill/<sid>/<uuid>.txt`），事件里只留引用（现有 body 已带）。

## 8. 查询投影

| 消费面 | 今天 | DO 里 |
|---|---|---|
| 列表（id/时间/cwd/父/availability） | `list()` + 头 | `sessions` 三个索引 |
| 标题 | 折叠 `session/title`（log-only，最新覆盖 ✅） | 派生列 `title/title_seq`，append 时更新；也可作 `projections('session-title')` 行；都能从 `events` 重建 |
| 搜索/事件窗口/追踪 | `session-query` 引擎 + 独立派生库 | 同库 `event_docs`+FTS；引擎不改 |

**写时派生**：抽取用上游 `extractSessionEventText`（纯 JS，只认一等事件类型 + 插件合入的 `todo/write`）✅，surface 用 `foldSurface` + `currentSessionMessageProjections` ✅。**增量**：`surfaceOp:{op:'replace',startSeq,endSeq}` 会把更早事件标 `shadowed` ✅（`documents.ts:classifySurface` 的 `replacements.shadowedSeqs`），append 事务里顺手 `UPDATE event_docs SET surface='shadowed' WHERE seq BETWEEN ? AND ?` 即可，无需全量重折叠。只有 `q_schema_version` 变化或回填旧会话时才全量重建。

**与 `session-query-sqlite` 合并**：保留其表结构意图，改三件：① 表名 `q_sessions`/`q_docs`/`q_fts`/`q_state`，`meta.q_schema_version` 代替 `PRAGMA user_version`；② 重置只 `DROP` `q_*`，绝不动 `sessions`/`events`/`projections`；③ `q_sessions.revision` 直接用 `sessions.revision`（同库同事务，不存在「持久面指针换了」）。于是从「事后 reconcile」变成「append 即索引」；`_reconcile` 留作修复工具（校验两边 revision 不一致的会话）。**中文检索**：`unicode61` 对连续汉字等价于整段匹配，子串搜不到 ⚠️；(a) 维持现状（与今天一致，推荐 v1）(b) `tokenize='trigram'` 做子串，索引更大 ❓ (c) 应用层字符级 `LIKE`。FTS5 不可用 ❓ 时退 `text LIKE '%kw%'` 全扫，<10 万行可接受。

## 9. 迁移路径、切换与回滚

| 阶段 | 写 | 读 | 真相 | 验收 |
|---|---|---|---|---|
| S1（今天） | 容器 JSONL + R2 同步 | 容器 | 容器盘 | — |
| S2a 影子 | JSONL 主 + DO 影子（fire-and-forget） | 容器 | 容器盘 | 影子成功率 >99.9%；`event_count`/`chain_digest` 与 JSONL 一致 |
| S2b 回填 | JSONL 主 | 容器 | 容器盘 | 逐会话「事件数 + 末 64 批摘要 + 导出等长」三条全绿 |
| S2c 切主 | DO 主 + JSONL 镜像（强一致） | **DO** | DO | 容器 SIGKILL 后续写；历史列表/搜索/下载不起容器；镜像滞后 = 0 |
| S3（可选） | Kernel 在 DO，provider 进程内 | DO | DO | 无 exec 会话零容器 |

**S2a/S2b**：影子写用同一 `(session_id, seq, batch_sha256)` 幂等键，失败只告警、**不阻塞 turn**。回填在容器里跑（能直接读本地 JSONL，复用 `readDecodedJsonlSource` + 流式链 ✅），按 1 MiB 批 import，主键幂等 + 回执去重，可重入。历史格式（v0–v3）在回填时一次迁到 v4，回填完成后 DO 里**不存在**历史代号，§5 的在线迁移只需应付「未来上游又 +1」。**双写窗口硬规则**（对应仓库 §9 风险 6）：写者按 `meta.mode` 决策，任一时刻只有一个权威；影子/镜像失败只降级、不改路由；路由变更只发生在容器重启（无 writer）或 DO 的 `blockConcurrencyWhile` 内。

**切主**：① 容器 drain（拒新 turn）→ 等最后 `flush` → 校验 `chain_digest`；② `meta.mode='authoritative'`，provider 配置切到 `session-persistence-do`（容器里换一行 patch）；③ 启动自检：`stat` 全部会话 + 随机 3 个全量导出与镜像逐字节比；④ 镜像转强一致，直到回滚窗口（建议 2 周）关闭。

**回滚**：读回滚 = 读路径切回镜像（滞后 >0 则丢最新批 ⚠️）；写回滚 = 先 `do→jsonl` dump 再切 provider（无风险）；对象回滚 = 不降级 `meta.schema_version`，新建对象导入后换路由；格式回滚 = **禁止**（`format_version` 只前进）。**`do→jsonl` dump 是一等公民**，同时承担回滚、目录形态、归档三件事，必须与导出共用 `serializeSessionLog` ✅ 以保证字节一致。

## 10. 差异表与未决问题

| # | 维度 | JSONL（rc.3） | DO SQLite | 影响 |
|---|---|---|---|---|
| 1 | 单写者 | 目录 `flock(2)`，进程死即释放，无过期 ✅ | 串行 + 租约（TTL 90 s）+ epoch 栅栏 | 写者崩溃后最多 90 s 不可写 |
| 2 | 租约过期 | **故意没有**（防僵住写者撕裂）✅ | **必须有**（否则死写者永久占位），靠栅栏防撕裂 | 需「栅栏 + CAS」两个机制 |
| 3 | 独占发布 | `link()` EEXIST + 暂存 + 复验 + 改名 ✅ | 同事务 swap + `next_seq` CAS | 少两次全量复验，语义等价 |
| 4 | 撕裂尾巴 | 可能，读时截断/写前重写 ✅ | 不可能 | 少一段路径 |
| 5 | append 持久性 / flush | write-behind（200 ms），flush = fsync + 物化 + 目录同步 ✅ | append 提交即持久 ⚠️，flush = 空屏障（仍验租约） | 每 turn 3–5 次 flush 变便宜 |
| 6 | 未物化会话 | 进程内可见，崩溃即消失 | create 即持久 | UI 可能看到空会话 |
| 7 | 跨进程可见性 | 物化后 | 立即 | 读一致性更好 |
| 8 | revision | 文件 stat 身份 | `${incarnation}:${revision}` | 跨重启可比（更强） |
| 9 | 代号载体 | 文件名 `session.vN.*` | `sessions.format_version` 列 | 导出时映射 |
| 10 | 历史 open | 透明迁移（内存准备 + 写时发布）✅ | 小会话同步、大会话后台作业；期间只读头 | **行为差**，未决 2 |
| 11 | 子会话迁移取证 | 扫目录 + child-local 容错 ✅ | `parent_session` 索引 + 逐子读 | 更简单 |
| 12 | 压缩 | zstd 帧 + 校验和 ✅ | 无（SQLite 页） | 仅备份/导出压 |
| 13 | 导出 | 从 handle 序列化 ✅ | 同（零改动） | 无差 |
| 14 | 搜索索引 | 独立库，版本不符整体 DROP ✅ | 同库 `q_*` 前缀，只 DROP 前缀 | 需改造 |
| 15 | 单会话上限 | 文件系统 | 对象 10 GB 共享 + 单事务/单请求预算 | 需归档 |

**未决问题**

1. **DO SQLite 能力面** ❓：`STRICT`/`WITHOUT ROWID`/FTS5/`json_extract`/窗口函数/`PRAGMA user_version·application_id·freelist_count`/单事务行数上限。做一张「一条 DDL、一条查询」冒烟清单，跑完回填本文。
2. **`open(read)` 遇历史格式**：JSONL 能「不发布地迁移并给出现代值」✅，DO 对大会话做不到。三选一：(a) 拒绝 + `formatStatus:'migration-required'`（最诚实，UI 要能显示「正在升级」）；(b) 只对小会话同步迁移（本文默认）；(c) 先归档 R2 再按需整段迁移。需产品拍板，它决定「升级后第一次打开老会话」的体验。
3. **`read` 没有流式**：`read(offset,length)` 只返回数组；S3 里 provider 在 DO 内读 100 MB 会撞 128 MB。要么给 seam 加 `readStream`（上游改动，需评估 3 个后端），要么承认超大会话只能导出/分页。**这是 S3 的真阻塞，S2 不受影响。**
4. **租约 TTL**：90 s 是猜的。长工具（bash 长任务、jobs）期间没有 flush ⚠️，`session-checkpoint-policy` 的三次 flush 是否够当心跳要确认；不够就得加显式心跳或按句柄存活延长。
5. **分片阈值与键**：6 GB 是规划值，要用 100 个会话的 `size_bytes` 实测（与仓库 Gate 0 抽样同批）；键选用户/workspace/`hash(sessionId)` 会影响事务边界与搜索范围。
6. **归档会话的 `open(read)`**：透明回灌（慢，语义完整）vs 明确报错（快，UI 引导恢复）。契约没有 `archived` 状态，只能借 `location.kind='do-archive'` 或新错误类型 ⚠️。
7. **R2 出站是否计入「每请求 6 条」** ❓：计入则 §7 大事件的批量 GET 并发要压到 2–3 或合并预取，直接决定 blob 溢出的可行性。
8. **中文/子串检索**：`unicode61` vs `trigram`（§8）；FTS5 不可用的退化要不要提前做。
9. **派生文档（`docs`）归属**：S2 由容器算（省 DO CPU）还是 DO 算（省一次序列化）？S3 必然移进 DO，届时 `extractSessionEventText`/`foldSurface` 要计入 30 s 预算。
10. **镜像强一致的成本**：每次 flush 同步写镜像 = 每 turn 多 3–5 次盘写；若镜像只为回滚，可否「定期 + 关窗全量 dump」替代（回滚丢 N 分钟而非 0）？风险偏好问题。
11. **上游漂移**：本文「导出与后端无关」基于 rc.3 ✅；pin 回 alpha.2 需重核（`readSessionLogText` 当时可能直接读文件 ❓，本机无 `5bda6f45` 历史）。`SESSION_FORMAT_VERSION` 每 +1 都要重看 §5 的迁移预算（v1→v2 的 9.14M→72,784 降序重排是最坏情况）。
12. **`list()` 规模**：`SELECT` 全部头行，几千没问题、几万要分页；`SessionPersistence.list` 无分页参数 ✅，分页只能在 `session-query` 层。

## 11. 引用与版本

**DSH 源码（`0.2.2-rc.3` @ `39163dd3`）**

- 契约 / 句柄 / 错误：`packages/session/session-persistence/src/{index,handle,errors,storage-contract}.ts`（可见性、`SessionLocation`、`SessionOwnershipLostError`、`assertContiguous`）
- 事件与头形状、`SESSION_FORMAT_VERSION=4`：`packages/core/session/src/types.ts:95,287,506`；代号文件名：`session-format/src/filename.ts`；迁移链：`session-format/src/chain.ts` + `session-format-v{0..3}-to-v{1..4}/`
- JSONL 后端：`.../session-persistence-jsonl/src/{lease,generation,storage,format}.ts`（`flock`、独占发布、流式迁移、write-behind）
- 查询与导出：`.../session-query-sqlite/src/schema.ts`（整体 DROP 的重置语义）、`.../session-query/src/{extraction,documents,cold-read}.ts`、`.../session-log-export/src/archive.ts`（`serializeSessionLog`/`readSessionLogText`）
- 迁移教训与发布规则：`.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.md`；`docs/subsystems/persistence.md`；`session-format-v3-to-v4/README.md#parent-catalog`

**仓库内**：`docs/dsh-module-split.md` §2/§4/§5；`docs/dsh-cloudflare.md` §6/§8/§11；`NOTES.md` 未决 2。

**对 NOTES 未决 2 的逐条回答**：代号 → `sessions.format_version`（数据列，不是文件名）；迁移链 → 保留逻辑，换成「整会话事务 swap + 大会话容器侧流式迁移 + 分批 import」；独占发布 → CAS + 单写者事务；revision → `${incarnation}:${revision}`；`flock` → epoch 栅栏 + 可过期租约（栅栏消除了「僵住写者撕裂日志」这个前提）；导出/迁移的物理形态 → rc.3 起导出已与后端无关 ✅，物理 JSONL 只剩「回滚、备份、旧工具」三种用途，统一由 `do→jsonl` dump 承担。

**Cloudflare**：每对象 10 GB、CPU 30 s、128 MB 内存、每请求 6 条出站连接、DO 串行处理请求，口径同仓库 §3（2026-11 官方文档）；本文新增的 API 级断言均标 ❓，需在目标 runtime 验证。
