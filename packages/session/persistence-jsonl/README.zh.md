---
description: "`ctx.sessionPersistence` 背后的 `SessionPersistence` 服务：把 record 事件追加到 JSONL、按会话 id 恢复、找最近会话并 flush 待写入。"
kind: "package-reference"
---

# @new-harness/session-persistence-jsonl

[English](README.md) | 中文

## Summary

`@new-harness/session-persistence-jsonl` 提供 `ctx.sessionPersistence`。它把每个已提交的 record event 写到 `<home>/sessions/<sessionId>.jsonl`，用 `ctx.records.restore()` 从文件恢复 record，查找最近会话，并 flush 待写入。第一行是 header；会话元数据（标题、createdAt、provider/model/reasoningEffort、Agent 模式 id `mode`、父会话 `parent`、可选的 token 预算 `budget`）也写在 header。之后一行一个 event。恢复时忽略文件末尾写了一半的行。`readSessionEvents(home, id)` 只读事件而不打开会话；`forkSession(home, id, { atSeq? })` 把前缀复制成新会话（连模型选择、模式与 token 预算一起复制），默认切在最后一个 `turn/end`。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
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

`open(id?, options?)` 在文件存在时恢复，否则创建文件与 record；`options.mustExist` 让「文件不存在」直接报错（resume 用它，拼错 id 不会悄悄开出一个空会话）。`latest()` 返回最近修改的会话 id。`list()` 按从新到旧返回 id。`flush()` 等所有待写入完成，并把自上次 flush 以来失败过的追加一起报成 `SessionWriteError`：它带每条丢掉的 `sessionId:seq` 与累计条数。报过就清空——重复抛同一个旧错误不会带来新信息，却会把只是瞬时写不动的会话判死；累计条数保留，所以「丢过几次」仍查得到。

本包还导出 `listSessions(home)`：不创建 context，直接读会话文件，返回 `{ id, updatedAt, title?, preview?, provider?, model?, reasoningEffort?, parent?, error? }`，`preview` 是第一条 user 消息压成的一行，`provider`/`model`/`reasoningEffort` 是会话当前的模型选择。读不出的文件（坏 JSONL、非当前格式版本）仍出现在列表里，但带 `error` 且没有从 header 推导的字段——不会显示成一个正常的空会话。`setTitle(id, title)` 把标题合并进 header。CLI 的 `sessions` 命令用这份列表。

`forkSession(home, id, options)` 复制一段事件前缀到新会话（返回新 id）。`options.atSeq` 是**含切点**的事件 seq，允许落在开放轮次中间，不存在的事件抛 `RangeError`；省略 `atSeq` 时复制到最后一个 `turn/end`（之后的尾部事件不复制）。子会话 header 在写文件时就记好继承标记 `meta: { forkedFrom: 源 recordId, inheritedEventCount: 前缀长度 }`；不追加任何合成事件。`forkSession` 不打开或激活子会话，也不改源文件。

## Understand the implementation

服务订阅 `record/append`，按文件排队追加，写入不会交错。打开已有文件时解析 header 与事件，校验 `seq`、`type` 与消息事件负载形状（由 `ctx.records.restore()` 做），再接管原事件与 meta。打开一个已经活着的 record 时直接返回，不再读文件。header 里的 `recordId` 与文件名不一致时直接报错，不会按新文件名恢复成另一条 record。

恢复后立即调用 `repairDanglingToolCalls(record)`：请求过但没有结果、且有 `tool/call` 的调用补一条 `TOOL_OUTCOME_UNKNOWN:` 的 `tool/result`（`isError: true`，可能已经执行）；没有 `tool/call` 的调用补一条 `TOOL_NOT_STARTED:`（`isError: true`，可以安全重试）。修复在 `open()` 返回前 flush 进文件；flush 失败则 `open()` 失败，不把只修在内存里的会话交出去。正常会话不会追加任何事件。检查点本身由 loop 驱动：本后端只提供 `flush()` 这个落盘屏障，`record/append` 的队列与 flush 保证已提交的事件在返回前写完。

这个后端保证「已提交的工作不丢」，不保证外部副作用恰好一次；未完成的 assistant 流可能根本没有形成事件，而中断的工具调用按上面的 unknown 结果恢复，不重放、不自动重试。

### 原子写与锁

会话头更新（`updateMeta` / `setTitle`）是读-合并-写整条 JSONL：它先在 `<home>/sessions/<id>.jsonl.lock` 上取跨进程写锁，再在锁内读当前 header、合并补丁，并用 `writeFileAtomic()`（同目录临时文件 + rename）替换整个文件。事件追加也在 `appendFile()` 前取同一把锁，所以 header 改写不会在另一个进程 append 时整文件替换、把事件盖掉；进程内的队列同时保证追加顺序。这样两个进程不会各自读到旧 header 后互相覆盖，读取方也不会看到半截 JSONL；写失败会保留原文件并清理临时文件。新建会话文件与 fork 出的会话文件同样用原子写。追加失败不会消失：`flush()` 把失败报成 `SessionWriteError` 并点名丢掉的 seq，让 loop 的检查点屏障判该轮失败；报过即清空，后续写入照常尝试，不会把实例永久判死。锁/原子写的工具细节见 [`@new-harness/atomic-write`](../../util/atomic-write/README.md)。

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

## Known Limitations

- **一个文件一条 record。** 没有压缩、索引或多 record 打包。
- **崩溃可能留下最后半行。** 下次读取忽略那一行；已提交的行完整。
- **header 不携带历史状态。** 恢复出的 record 只看到文件里的事件；header 只放格式版本、record id、fork 元信息与会话元数据。
- **只有一个格式版本，不做迁移。** `SESSION_FORMAT_VERSION` 是 `3`：历史由替换事件（`compaction/prune`、`compaction/checkpoint`）折叠派生。读到其它版本直接报 `session format version N; this build reads version 3 and does not migrate`，所以升级到本构建等于开新会话。没有旁路元数据文件：标题与其它 meta 字段都在 header 里。
- **并发写共用一把锁。** header 改写与事件追加在 `<id>.jsonl.lock` 上串行；锁超时让写入失败，不会无锁继续。

## Dev Note

持久化刻意放在 `record` 外面：日志不知道文件，写入方只消费事件和 `restore()` seam。这样内存日志可测，文件格式也可替换。
