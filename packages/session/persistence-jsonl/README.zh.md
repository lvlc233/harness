---
description: "`ctx.sessionPersistence` 背后的 `SessionPersistence` 服务：把 record 事件追加到 JSONL、按会话 id 恢复、找最近会话并 flush 待写入。"
kind: "package-reference"
---

# @new-harness/session-persistence-jsonl

[English](README.md) | 中文

## Summary

`@new-harness/session-persistence-jsonl` 提供 `ctx.sessionPersistence`。它把每个已提交的 record event 写到 `<home>/sessions/<sessionId>.jsonl`，用 `ctx.records.restore()` 从文件恢复 record，查找最近会话，并 flush 待写入。第一行是 header；会话元数据（标题、createdAt、preset/provider/model/reasoningEffort、计划模式 `plan`、可选的 token 预算 `budget`）也写在 header。之后一行一个 event。恢复时忽略文件末尾写了一半的行。`readSessionEvents(home, id)` 只读事件而不打开会话；`forkSession(home, id, { at? })` 把前缀复制成新会话（连模型选择、计划模式与 token 预算一起复制），默认切在最后一个 `turn/end`。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { Context } from 'cordis'
import RecordStore from '@new-harness/record'
import SessionPersistence from '@new-harness/session-persistence-jsonl'

const ctx = new Context()
await ctx.use(RecordStore)
const persistence = new SessionPersistence(ctx, { home: '<harness home>' })

const opened = await persistence.open()          // new session
opened.record.append('user/message', { content: 'hello' })
await persistence.flush()

const sessionId = opened.sessionId
// later, in a new process:
const restored = await persistence.open(sessionId)
restored.record.deriveMessages()
```

`open(id?)` 在文件存在时恢复，否则创建文件与 record。`latest()` 返回最近修改的会话 id。`list()` 按从新到旧返回 id。`flush()` 等所有待写入完成。

本包还导出 `listSessions(home)`：不创建 context，直接读会话文件，返回 `{ id, updatedAt, title?, preview?, provider?, model?, reasoningEffort?, plan, preset?, skeleton?, parent? }`，`preview` 是第一条 user 消息压成的一行，`provider`/`model`/`reasoningEffort` 是会话当前的模型选择，`plan` 是计划模式状态（`false` 也明确给出）——客户端列表因此不用打开会话正文就能显示模型与计划模式。`setTitle(id, title)` 写旁路文件 `<id>.meta.json`；`listSessions` 优先使用显式标题。CLI 的 `sessions` 命令两者都用。

`forkSession(home, id, options)` 复制一段事件前缀到新会话（返回新 id）。`options.atSeq` 是**含切点**的事件 seq，允许落在开放轮次中间，不存在的事件抛 `RangeError`；省略 `atSeq` 时沿用旧行为——复制到最后一个 `turn/end`（之后的尾部事件不复制）。旧口径 `options.at`（不含切点）仍保留，两者不能同时给。子会话 header 在写文件时就记好继承标记 `meta: { forkedFrom: 源 recordId, inheritedEventCount: 前缀长度 }`；不追加任何合成事件，`hidden` 只保留完全落在前缀里的区间。`forkSession` 不打开或激活子会话，也不改源文件。

## Understand the implementation

服务订阅 `record/append`，按文件排队追加，写入不会交错。打开已有文件时解析 header 与事件，校验 `seq` 与 `type`，再调用 `ctx.records.restore()` 接管原事件、meta 与隐藏区间。打开一个已经活着的 record 时直接返回，不再读文件。

恢复后立即调用 `repairDanglingToolCalls(record)`：有工具调用但没有结果的记录会补一条 `TOOL_OUTCOME_UNKNOWN:` 的 `tool/result`（`isError: true`），并在 `open()` 返回前 flush，把修复写进文件；flush 失败则 `open()` 失败，不把只修在内存里的会话交出去。正常会话不会追加任何事件。检查点本身由 loop 驱动：本后端只提供 `flush()` 这个落盘屏障，`record/append` 的队列与 flush 保证已提交的事件在返回前写完。

这个后端保证「已提交的工作不丢」，不保证外部副作用恰好一次；未完成的 assistant 流可能根本没有形成事件，而中断的工具调用按上面的 unknown 结果恢复，不重放、不自动重试。

### 原子写与锁

会话头更新（`updateMeta` / `setTitle`）是读-合并-写整条 JSONL：它先在 `<home>/sessions/<id>.jsonl.lock` 上取跨进程写锁，再在锁内读当前 header、合并补丁，并用 `writeFileAtomic()`（同目录临时文件 + rename）替换整个文件。这样两个进程不会各自读到旧 header 后互相覆盖，读取方也不会看到半截 JSONL；写失败会保留原文件并清理临时文件。session 事件追加仍是单写者假设下的顺序 append，**不**走这把锁——跨进程同时 append 同一会话不在本后端保证内。新建会话文件与 fork 出的会话文件同样用原子写。锁/原子写的工具细节见 [`@new-harness/atomic-write`](../../util/atomic-write/README.md)。

## Further Exploration

- [`@new-harness/session-persistence`](../persistence/README.md)——本包实现的 service definition。
- [`@new-harness/record`](../../core/record/README.md)——事件日志、projection、deriveMessages、restore。
- [`@new-harness/home-paths`](../../util/home-paths/README.md)——会话文件布局。

## Model Experience

### What the model sees

不直接看到；恢复出的事件通过 `deriveMessages()` 变成模型历史。

### Token effect

无；同样的事件产生同样的消息。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **一个文件一条 record。** 没有压缩、索引或多 record 打包。
- **不是原子 rename。** 崩溃可能留下最后半行；读取时忽略，不修复。
- **隐藏区间放在 header。** 恢复后不会把 replace 当作 event 重放。
- **只有一个格式版本，不做迁移。** `SESSION_FORMAT_VERSION` 是 `2`；读到其它版本直接报 `session format version N; this build reads version 2 and does not migrate`。新写入没有旁路元数据文件，`sessionMetaFile()` 只为 CLI 清理旧 v1 文件保留。版本号只在真正发布、且有值得保留的旧数据时才 bump，那时再同时引入迁移。
- **没有文件锁。** 并发写同一个会话未定义。

## Dev Note

持久化刻意放在 `record` 外面：日志不知道文件，写入方只消费事件和 `restore()` seam。这样内存日志可测，文件格式也可替换。
