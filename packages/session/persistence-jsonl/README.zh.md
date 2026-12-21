---
description: "`ctx.sessionPersistence` 背后的 `SessionPersistence` 服务：把 record 事件追加到 JSONL、按会话 id 恢复、仲裁会话文件的写权（生命周期租约），并提供交接。"
kind: "package-reference"
---

# @new-harness/session-persistence-jsonl

[English](README.md) | 中文

## Summary

`@new-harness/session-persistence-jsonl` 提供 `ctx.sessionPersistence`。它是 record 的提交端口：每条 event 先写进 `<home>/sessions/<sessionId>.jsonl`，写成功才进入内存日志，所以不存在「已提交但没落盘」的状态。它用 `ctx.records.restore()` 从文件恢复 record，查找最近会话，并仲裁会话文件的写权——一个文件同一时刻只有一个写者（生命周期租约），第二个写者当场失败，要接同一个会话必须显式交接。第一行是 header；会话元数据（标题、createdAt、provider/model/reasoningEffort、Agent 模式 id `mode`、用户固定的模式 `pinnedMode`、父会话 `parent`、可选的 token 预算 `budget`）也写在 header。之后一行一个 event。打开时原子移除末尾半行。`readSessionEvents(home, id)` 只读事件而不打开会话；`forkSession(home, id, { atSeq? })` 把前缀复制成新会话（连模型选择、模式与 token 预算一起复制），默认切在最后一个 `turn/end`。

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

`open(id?, options?)` 在文件存在时恢复，否则创建文件与 record；`options.mustExist` 让「文件不存在」直接报错（resume 用它，拼错 id 不会悄悄开出一个空会话）。**`open()` 是纯读**：它不补任何事件，悬空工具调用的修复发生在轮次开头（loop 的 `#turn`）。

`append` 必须 `await`：写入失败时文件截回已提交长度、这条事件从未存在（内存没推进、seq 不变），调用方拿到 `SessionCommitError`（点名 `sessionId` 与 `seq`）；截断也失败时拿到 `RecordPoisonedError`，该 record 自此拒绝追加。`flush()` 只是等串行链排空的屏障——提交点已经在 `append()` 上，没有滞后失败可汇报。`latest()` 返回最近修改的会话 id，`list()` 按从新到旧返回 id。

**写权**：`open()` 取会话文件的生命周期租约（`<id>.jsonl.lease` 写持有者 pid），并登记进进程内归属表。本进程另一个实例 `open()` 同一个 id 直接抛 `SessionWriteConflictError`；另一个进程在持有者活着时同样被拒，持有者已退出才接管。要接同一个已打开的会话必须显式交接：`open(id, { takeOver: 上一个持有者 })` 或 `handOver(id, to)`。交接排在串行链上，排空后把 record 实例连同已提交的日志与 seq 交给新持有者，只改绑 store 与提交端口——新持有者从当前长度接着编号，不会出现两份各自编号的日志。`handOver` 之后旧实例不再写这个会话：`updateMeta` / `setTitle` 对它报错。

本包导出的 `listSessions(home)` 无需创建 context，每个会话文件只读一次。返回的每行包含 `{ id, updatedAt, title?, preview?, provider?, model?, reasoningEffort?, mode?, pinnedMode?, parent?, error? }`。`preview` 是首条用户消息的单行预览。`provider`、`model` 和 `reasoningEffort` 表示当前模型选择，`mode` 表示当前 Agent 模式，`pinnedMode` 只在用户固定模式时出现。文件读取失败（如 JSONL 损坏或格式版本不符）时保留该行，写明 `error`，省略预览和从会话头读取的字段。`setTitle(id, title)` 把标题合并进会话头。CLI 的 `sessions` 命令使用这份列表。

`forkSession(home, id, options)` 复制一段事件前缀到新会话（返回新 id）。`options.atSeq` 是**含切点**的事件 seq，允许落在开放轮次中间，不存在的事件抛 `RangeError`；省略 `atSeq` 时复制到最后一个 `turn/end`（之后的尾部事件不复制）。子会话 header 在写文件时就记好继承标记 `meta: { forkedFrom: 源 recordId, inheritedEventCount: 前缀长度 }`；不追加任何合成事件。`forkSession` 不打开或激活子会话，也不改源文件。

`deleteSessionFile(home, id)` 取得同一份写租约后直接删除文件，无需读取内容，损坏的日志也能删除。调用前须释放已打开的写者。写权冲突抛出 `SessionWriteConflictError`，文件不存在返回 `false`。`SessionTargetError.reason` 区分非法 id（`invalid-id`）和指定恢复时不存在的目标（`not-found`）。

## Understand the implementation

本包不再订阅 `record/append`：它给 `records.restore()` 的是一个提交端口，record 的 `append()` 在写成功之后才把 event 推进内存日志。提交写入与 header 改写共用每个文件一条串行链，写入不会交错。打开已有文件时解析 header 与事件，校验 `seq` 密排、`type` 与消息事件负载形状（由 `ctx.records.restore()` 做），再接管原事件与 meta。header 里的 `recordId` 与文件名不一致时直接报错，不会按新文件名恢复成另一条 record。末尾半行与缺换行的最后一行在恢复前原子重写一次，保证下一次追加从完整行开始。

`open()` 不写任何事件。悬空工具调用的修复（`repairDanglingToolCalls`，来自 record 包）在轮次开头由 loop 调用：请求过但没有结果、且有 `tool/call` 的调用补一条 `TOOL_OUTCOME_UNKNOWN:` 的 `tool/result`（`isError: true`，可能已经执行）；没有 `tool/call` 的调用补一条 `TOOL_NOT_STARTED:`（`isError: true`，可以安全重试）。正常会话不会追加任何事件。

这个后端保证「已提交的工作不丢」，不保证外部副作用恰好一次；未完成的 assistant 流可能根本没有形成事件，而中断的工具调用按上面的 unknown 结果恢复，不重放、不自动重试。

### 写权、原子追加与原子写

**租约，不是每行一把锁。** 锁串行化字节，租约仲裁编号权：两个写者交替写，各自的 seq 仍然冲突。所以事件追加与 header 改写都不再取文件锁——租约是唯一的写权来源，留着锁只会把「租约被绕过」变成静默串行而不是明面的冲突。

追加是原子的：`open(file, 'a')` 之后用 `FileHandle.write` 循环补短写（write 可能只写一部分而不报错），成功后推进 `committedLength`；失败时 `truncate` 回已提交长度，这一行要么完整可见、要么完全不可见；回退也失败时文件状态未知，record 进入 poisoned 终态。打开就失败时一个字节都没写，不需要回退。

会话头更新（`updateMeta` / `setTitle`）是读-合并-写整条 JSONL，用 `writeFileAtomic()`（同目录临时文件 + rename）替换整个文件，读取方不会看到半截 JSONL。它与事件追加排在同一条串行链上，排在已提交的写入之后，替换之后 `committedLength` 跟着更新。没有写权就没有 header 的改写权：会话不在本实例手里时直接报错，而不是绕过租约去整文件替换一个别人正在写的文件。新建会话文件与 fork 出的会话文件同样用原子写。原子写的工具细节见 [`@new-harness/atomic-write`](../../util/atomic-write/README.md)。

释放顺序是先删磁盘租约、成功后才撤归属表与 record；租约删不掉时归属表项留着并计入 `releaseFailures`——宁可让下一个打开者当场失败，也不让一条没人持有的会话被第二个写者接管。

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
- **崩溃可能留下最后半行。** 重新打开时原子移除这行，修复失败则打开失败。
- **header 不携带历史状态。** 恢复出的 record 只看到文件里的事件；header 只放格式版本、record id、fork 元信息与会话元数据。
- **只有一个格式版本，不做迁移。** `SESSION_FORMAT_VERSION` 是 `3`：历史由替换事件（`compaction/prune`、`compaction/checkpoint`）折叠派生。读到其它版本直接报 `session format version N; this build reads version 3 and does not migrate`，所以升级到本构建等于开新会话。没有旁路元数据文件：标题与其它 meta 字段都在 header 里。
- **一个文件同一时刻只有一个写者。** 第二个写者当场失败；要接同一个会话必须显式交接。租约删不掉时该会话在本进程里会一直打不开（归属表项留着），`releaseFailures` 记着。
- **掉电可能丢连续尾部。** 追加不做 fsync：进程崩溃不丢已提交的行，掉电可能丢最后若干条已提交事件。已坏文件不自愈。

## Dev Note

持久化刻意放在 `record` 外面：日志不知道文件，写入方只消费事件和 `restore()` seam。这样内存日志可测，文件格式也可替换。
