---
description: "`ctx.records` 背后的 `RecordStore` 服务：活跃的只追加 record 日志、经校验的无损 JSON 事件、按 event 类型注册且保留用户内容块的模型消息 projection、隐藏的替换区间，以及 fork。"
kind: "package-reference"
---

# @new-harness/record

[English](README.md) | 中文

## 概述

`@new-harness/record` 提供 `ctx.records`：一个 `RecordStore` 服务，拥有活跃的 `Record`，以及所有 record 共享的一张 projection 表。一条 record 是只追加的日志，里面的 event 经过校验且不可变，`seq` 连续无洞；每个 event 的负载都会被深拷贝并冻结，所以调用方事后怎么改都改不了已提交的历史。同一条日志通过按类型注册的 projection 派生出模型可见消息，把被替换的区间从派生表面隐藏掉而不删除它们，还能 fork 出一条独立子 record 复制某段前缀。`user/message` 事件也可以带内容块，projection 会保留它们：带图片或文件的一轮用户输入把附件交给派生历史，而不是压成一句说明。图片块存的是 `ImageAttachmentRef`，文件块存的是 `FileAttachmentRef`，都不是 base64 或文件字节：`appendUserMessage()` 只接受已存储的引用，内联图片在提交前即被拒绝；它还会校验文件引用（文件没有字节输入形状）。本包只在内存里存东西，不认识 agent、loop 或提供方。挂载服务只注册 `ctx.records`，不创建任何 record。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制](#known-limitations)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 挂载服务

`RecordStore` 继承 Cordis 的 `Service`，把自己注册为 `ctx.records`，同时也是本包的默认导出。`Record` 类也导出，但实例来自 `create()` 或 `fork()`。

```text
import { Context } from 'cordis'
import { brandString } from '@new-harness/brand'
import RecordStore from './src/index.ts'
import type { RecordId } from './src/index.ts'

const ctx = new Context()
await ctx.use(RecordStore) // provides ctx.records

const record = ctx.records.create(brandString<RecordId>('r1'))
// create() with no argument allocates record-<n>
```

### 追加事件

```text
import type { CallId } from '@new-harness/record'

const cid = (raw: string): CallId => brandString<CallId>(raw)

record.append('user/message', { content: 'hello' })
record.append('assistant/message', {
  content: '',
  toolCalls: [{ callId: cid('call-1'), name: 'read', arguments: '{"path":"a.txt"}' }],
})
record.append('tool/result', { callId: cid('call-1'), content: 'ok', isError: false })

record.seq          // 3
record.eventAt(1)   // the assistant event, or undefined
record.events()     // readonly RecordEvent[], frozen, in seq order
```

`append()` 返回已提交的 `RecordEvent`，`seq` 从 0 开始连续分配，另外打一个 `time` epoch 毫秒时间戳。负载必须能无损往返 JSON：`bigint`、函数、symbol、值为 `undefined` 的字段、非有限数、环、稀疏数组空洞，以及非普通对象（`Date`、`Map`、类实例）都会以 `record event data is not lossless JSON at <path>: <reason>` 被拒绝，而被拒绝的负载什么也不会提交。

除了三种消息事件，loop 还会写持久化生命周期事件：`turn/start { input, source? }`、`turn/end { steps, outcome }`、`step/start { index }`、`step/end { index, toolCalls }`、`request/header { step, provider, model, tools?, estimatedInputTokens?, contextWindow?, estimate? }` 与 `assistant/attempt { step, attempt, provider, model, outcome, error?, usage?, firstTokenMs?, durationMs? }`。一次**真实 provider 调用**写一条 `assistant/attempt`（成功的调用也写），`provider` / `model` 是这次尝试真正落到的路由，fallback 后与这一步的 `request/header` 不同；`attempt` 是整条调用链里从 1 开始的序号，`outcome` 是 `completed` / `failed` / `cancelled`，`usage` 是 provider 报告的计量，`error` 是失败或取消时的单行 `<CODE>: <message>`。`durationMs` 是从那次尝试开始到终止事件的毫秒整数；`firstTokenMs` 是从开始到第一个非终止事件的毫秒整数，attempt 全程没有产出事件时省略。provider 根本没被构建出来的尝试不写这条事件。token 用量只记在 attempt 上：`assistant/message` 只有正文、工具调用与块，没有 `usage`。`request/header.tools` 按 schema 顺序列出这一步发给模型的工具名，这一步没有工具时省略该字段。header 也带这一步的输入估算：`estimatedInputTokens` 是总量，`estimate` 把它拆成 `text` / `files` / `tools` / `images` / `unknownImages` / `total`（四项已计数的分项之和等于 `total`，`unknownImages` 是没有图片估算口径覆盖的图片张数），`contextWindow` 是这份估算的分母——只有模型能力声明了窗口时才写。三个字段都是可选的，record 只把它们当普通数字存：不带它们追加的 header 保持旧形状，它们也都不改变模型看到的内容。生命周期事件只记步号，不再带构成模式的 `phase` / `node`；旧日志里多出来的这些字段不被读取。这些事件只进日志，不投影进模型历史，所以重放能重建 turn/step 边界，以及每一步的模型路由与工具面，而模型看到的内容不变。

任务注册表还写两条后台任务生命周期事件：`job/start { id, kind, label, startedAt, tool? }` 与 `job/end { id, status, exitCode?, endedAt, detail? }`；`status` 是 `completed`、`killed` 或 `failed`。同一 id 只有 start、没有 end 表示结算没有被记录（进程在任务结束前退出）：读日志的一方必须把它保留为**不完整历史**，不能推断完成或失败，也不能重放。逐条输出不进 record——输出环只在宿主进程内存里。

检查点失败会写一条 `checkpoint/failed { barrier, error }`（`barrier` 是 `step` / `request` / `tool`）；它只用于恢复现场与断言，不投影进模型历史。恢复时对悬空工具调用补的 `tool/result` 是普通结果事件（`isError: true`，内容以 `TOOL_OUTCOME_UNKNOWN:` 开头），因此派生历史、replay 与 UI 都按普通工具结果处理，不会重试调用。

### 派生模型历史

```text
import type { Message } from '@new-harness/record'

const messages: readonly Message[] = record.deriveMessages()
// [{ role: 'user', content: 'hello' },
//  { role: 'assistant', content: '', toolCalls: [...] },
//  { role: 'tool', callId: 'call-1', content: 'ok' }]
```

三种 event 类型有内置 projection；其他类型留在日志里，直到为它注册 projection 才会进入历史。

| Event 类型 | 派生出的消息 |
|---|---|
| `user/message`（可选 `blocks`） | `{ role: 'user', content }`，event 带块时一并带 `blocks` |
| `assistant/message`（可选 `blocks`） | `{ role: 'assistant', content }`，event 带 `toolCalls` 与 `blocks` 时一并带上 |
| `tool/result`（可选 `blocks`） | `{ role: 'tool', callId, content }`，event 带 `isError` 时补 `isError: true`，带 `blocks` 时一并带上 |

`user/message` 事件可以在 `content` 旁边带 `blocks`：事件的 `content` 是拼平的文本（标题、检索与旧读取方用它），`blocks` 保留有序的块，让图片与文件能在派生后留下。每块是 `{ type: 'text', text }`、`{ type: 'image', attachment }` 或 `{ type: 'file', attachment }`，`attachment` 是 `@new-harness/attachment` 的 `ImageAttachmentRef` / `FileAttachmentRef`；事件里存的是引用，不存 base64 或文件字节。图片没有内联写入路径：先用 `ctx.attachments.put()` 存好字节，再把得到的引用交给 `appendUserMessage()`。文件同样只接受 `ctx.attachments.putFile()` 产出的完整引用，半截引用会被拒绝。

`user/message` 还可以带 `source` 标签，记录这条提示词从哪里来：用户直接输入通常省略，排队执行是 `queue`，运行中注入当前轮是 `steer`。`source` 只供历史与审计读取；派生消息和模型请求不受它影响，旧日志没有该字段时形状不变。

```text
const imageRef = await ctx.attachments.put({ mediaType: 'image/png', data: 'iVBORw0KGgo=' })
await record.appendUserMessage({
  content: '这张图里是什么？',
  blocks: [
    { type: 'text', text: '这张图里是什么？' },
    { type: 'image', attachment: imageRef },
    { type: 'file', attachment: notesRef }, // 来自 ctx.attachments.putFile()
  ],
})
// 提交的 event：[{ type: 'text', text: '...' }, { type: 'image', attachment: { id, mediaType, size, sha256 } },
//               { type: 'file', attachment: { id, mediaType, size, sha256, name } }]
// deriveMessages(): [{ role: 'user', content: '这张图里是什么？', blocks: [...] }]
```

把内联图片交给同步 `append()` 会抛错并点名 `appendUserMessage()`；交给 `appendUserMessage()` 会以 `inline base64 is no longer accepted` 拒绝（先存引用）。`tool/result` 与 `assistant/message` 也只接受只带引用的 `blocks`（例如工具返回的图片引用），写内联图片块、缺 `content` 或 `tool/result` 缺 `callId` 同样被拒绝。每条消息事件的负载在 `append()` 与 `restore()` 两处都按当前形状校验：只带引用的块在写入时不需要服务，因此派生历史可以原样写回；仍带内联块的旧日志直接报错，不会被派生。

### 覆盖 projection

```text
const off = ctx.records.registerProjection('user/message', () => undefined)
record.deriveMessages() // the user event no longer reaches history
off()                   // restores the previous projection
```

`registerProjection()` 把 projection 存在 store 上，所以覆盖对该 store 的每条 record 都生效，包括在调用之前就已提交的 event。返回 `undefined` 会把该 event 从历史里去掉；返回一条 `Message` 会替换内置形状。返回的 disposer 只在当前注册仍是它装的那一个时，才恢复先前的 projection。

新增 event 类型靠声明合并，目标是拥有 `RecordEventMap` 的导出子路径 `@new-harness/record/types`，和 `tests/record.spec.ts` 对 `test/note` 做的一样：

```text
declare module '@new-harness/record/types' {
  interface RecordEventMap {
    'test/note': { text: string }
  }
}
```

声明之后，该类型在 `append()`、`events()` 与 `registerProjection()` 里都能用；要进入派生历史，仍然需要一个 projection。

### 在派生表面上隐藏已提交区间

```text
record.append('assistant/message', { content: 'summary' }, {
  surface: 'replace',
  startSeq: 0,
  endSeq: 1,
})
// deriveMessages(): the summary, plus everything after seq 1
// events(): all four events, including the replaced pair
```

`surface: 'replace'` 要求两个边界都给、都是整数，并且（在本 event 追加之前）满足 `0 <= startSeq <= endSeq < record.seq`。它只把这些 seq 从 `deriveMessages()` 里隐藏；event 仍在日志里，`eventAt()` 照样返回它们，`seq` 也照样计入它们。

### fork 一条 record

```text
const child = record.fork()      // copy every committed event
const partial = record.fork(0)   // copy seq 0 only; the boundary is inclusive

child.id                        // a fresh record-<n>
child.meta                      // { forkedFrom: 'r1', inheritedEventCount: n }
child.append('user/message', { content: 'child-only' }) // parent.seq unchanged
```

`fork()` 把前缀复制进一条新的独立 record，并把 `forkedFrom` 与 `inheritedEventCount` 记进它冻结的 `meta`。边界默认是最新一条 event，必须是已提交日志内的整数；空 record 在边界为 `-1` 或 `0` 时 fork 出空子 record。fork 还会继承在边界处已经生效的替换区间；父 record 之后新增的区间只留在父 record。

### 查找、列出与遗忘 record

```text
ctx.records.get(record.id)    // Record | undefined
ctx.records.list()            // readonly Record[], frozen, in creation order
ctx.records.remove(record.id) // drops the registry entry and detaches it; reads still work
```

### 观察追加

```text
ctx.on('record/append', (subject, event) => {
  // subject: the Record, event: the committed event
})
```

event 进入日志之后，store 在自己的 context 上发布 `record/append`，每次追加一条；每个监听器都会看到所有 record，所以按 `subject` 过滤。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

三个文件，三件事：store 拥有注册表和唯一一张 projection 表，一条 record 拥有一个只追加日志，`types.ts` 拥有词汇。这个切分跟随两件必须解耦的事——已经提交的是什么（不可变、编号连续），以及模型能看见什么（派生、可覆盖、可隐藏）。派生是对已提交状态的纯读：本包从不构造请求，也从不联系提供方。

### 提交路径

```text
append(type, data, options)
  -> if options.surface === 'replace': validate startSeq/endSeq against the committed log
  -> snapshot(data): deep copy + freeze + reject anything JSON cannot round-trip
  -> push Object.freeze({ seq: log.length, time: Date.now(), type, data })
  -> store.publishAppend(record, event)  ->  ctx.emit('record/append', record, event)
  -> return the frozen event
```

所有拒绝都发生在 push 之前，所以一次失败的 append 不动 `seq`，也不发布任何东西。snapshot 是复制而不是信任调用方的对象：数组与普通对象逐层重建并冻结，这就是为什么调用方改自己传进来的对象改不动历史。

### 派生历史

```text
deriveMessages()
  -> for each committed event in seq order:
       skip it if its seq falls inside a hidden replacement range
       projection = store.projectionFor(event.type) ?? builtinMessage
       push projection(event) when it returns a message
  -> return Object.freeze(messages)
```

projection 在派生时解析，不随 event 一起存，所以注册、替换或摘掉一个 projection 会改变该类型所有已有 event 的派生结果。隐藏区间记在 record 上，不在日志里，因此日志始终是「发生了什么」的完整记录，而派生表面可以是「模型该看什么」。

### 不变量

- `seq` 连续：event 编号 `0..n-1` 无空洞，且 `record.seq === record.events().length`。
- 已提交 event 与调用方脱离并冻结；`append()` 之后改原负载，读者看到的东西不变。
- 被拒绝的负载既不提交，也不发布。
- 每次返回的集合都是新的冻结数组；日志增长不会改变更早的 `events()` 或 `deriveMessages()` 快照。
- 隐藏区间只影响 `deriveMessages()`；没有任何东西从日志里被移除。
- fork 复制日志数组，从不共享它，所以往子 record 追加碰不到父 record。
- projection 表按 store 划分，该 store 的每条 record 共用。

### 错误与消息

本包不声明错误码。每次拒绝都是一个普通 `Error`，消息固定；需要分支的调用方按文本匹配。

| 情形 | 消息 |
|---|---|
| 负载不是无损 JSON | `record event data is not lossless JSON at <path>: <reason>` |
| `surface: 'replace'` 只给了一个边界 | `replace needs both startSeq and endSeq` |
| `surface: 'replace'` 的边界不是整数 | `replace bounds must be integers` |
| `surface: 'replace'` 的区间超出已提交日志 | `replace range <startSeq>..<endSeq> is outside the committed log` |
| `fork()` 的边界超出已提交日志 | `fork boundary <boundary> is outside the committed log` |
| `create()` 的 id 已在注册表里 | `record "<id>" already exists` |

JSON 路径之后的 `<reason>` 是 `non-finite number`、`unsupported bigint`、`unsupported function`、`unsupported symbol`、`cycle`、`sparse array hole`、`non-plain object`、`undefined value` 之一。路径是以 `data` 为根的点分路径，例如 `data.toolCalls[0].arguments`。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `RecordStore` 服务：`create`、`get`、`list`、`remove`、projection 表、为 fork 服务的 `spawn`、可选的 `attachments()` 访问器、`publishAppend`、`ctx.records` 增强与默认导出 |
| [`src/record.ts`](src/record.ts) | `Record`：追加校验（拒绝内联图片）、`appendUserMessage()` 归一、派生历史、`fork`，以及 `record/append` 事件声明 |
| [`src/types.ts`](src/types.ts) | `RecordId`、`RecordSeq`、`CallId`、`AssistantToolCall`、`MessageImageBlock`、`MessageFileBlock`、`MessageBlock`、`UserMessageImageInput`、`UserMessageFileInput`、`UserMessageBlockInput`、`UserMessageInput`、`Message`、`RecordEventMap`、`RecordEventType`、`RecordEvent`、`MessageProjection`、`AppendOptions`、`RecordMeta` |
| [`tests/record.spec.ts`](tests/record.spec.ts) | 行为契约：提交、拒绝、脱离、派生（含附件引用的用户内容块）、覆盖、替换区间、fork、注册表、事件与生命周期请求头 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要下面的机制时再读这些。

- [`src/record.ts`](src/record.ts)——无损 JSON 快照校验、三个内置 projection 与 fork 都在一个文件里。
- [`src/types.ts`](src/types.ts)——词汇表，包括可合并扩展的 `RecordEventMap` 与 `AppendOptions` 的表面控制。
- [`tests/record.spec.ts`](tests/record.spec.ts)——契约；里面的 `test/note` 增强就是新增 event 类型的完整示例。
- [`../../agent/loop/src/index.ts`](../../agent/loop/src/index.ts)——把派生消息映射到 `@new-harness/llm` 消息形状的调用方。

-----

<a id="model-experience"></a>
## 模型体验

本包紧挨在模型请求的上游，但从不构造请求。`deriveMessages()` 是它唯一的模型向表面，是否转发由调用方决定。

### 模型看到什么

可能是派生的那个数组，而且只能经由调用方。一条派生 `Message` 带 `role` 与 `content`；user 消息还可能带 `blocks`（文本加已存储的图片引用），assistant 消息可能带 `toolCalls`（`callId`、`name`、`arguments`），tool 消息带 `callId` 与可选的 `isError`。record 不加系统提示词、不加封装、不加编号、不在消息之间加分隔：派生数组就是按 `seq` 顺序投影出来的 event。被 `surface: 'replace'` 隐藏的 event，正是模型看不到的那些。

### Token 影响

本包不产生也不计量。record 不统计、不估算、不截断、不摘要；每个已提交 event 都留在内存里，每个未被隐藏的 event 无论多长都会进派生数组。到模型手里的文本就是当初提交的文本。

### KV Cache 影响

间接。`deriveMessages()` 每次调用都从日志重算，对同一条日志和同一张 projection 表返回同一序列，因此只在末尾追加的调用方交给模型的是稳定前缀。注册一个 projection 或加一个替换区间，会从下一次调用起改变前缀。本包自己不缓存任何东西，也不持有提示词状态。

<a id="known-limitations"></a>
## 已知限制

这些是当前约定本身的约束，不是任务积压。

- **只在内存里。** 没有持久化、没有文件、重启后无法回放：record 的寿命等于 store 和进程的寿命。
- **校验是结构性的，不是语义性的。** 任何带声明键的普通对象都会被接受；`tool/result` 指名一个不存在的 `callId` 照样提交成功，调用与结果从不配对检查。
- **没有删除，也没有压缩。** 只追加：被替换的 event 留在日志里、留在 `events()` 里，日志永不缩短。
- **没有按 record 划分的 projection。** 一个 store 一张表；某条 record 无法退出某个覆盖。
- **新增 event 类型必须走 `/types` 子路径。** `RecordEventMap` 声明在 `src/types.ts`，该文件导出为 `@new-harness/record/types`；对包根做声明合并到不了这里，因为包根只是再导出这个接口。
- **错误不带 code。** 调用方必须匹配消息文本，文本是稳定的但不可机器识别。
- **`time` 是挂钟时间。** 同一毫秒提交的两条 event 共享时间戳；`seq` 是唯一的顺序依据。
- **图片块是附件引用。** 事件里不存图片字节；内联 base64 完全不被接受（先用 `ctx.attachments.put()` 存字节），要读回字节需要附件 provider。
- **只写引用块。** `user/message`、`assistant/message` 与 `tool/result` 都可以带 `blocks`，但三者上的内联图片都会被拒绝；图片必须先进附件 provider。loop 自己写的 assistant 回复仍是文本（流里没有图片事件），工具返回的图片引用会原样透传。
- **文件块只是引用。** 文件没有内联字节形状，record 里也没有归一上传路径：`appendUserMessage()` 只校验引用形状并拒绝半截引用，存字节仍是调用方的事（`ctx.attachments.putFile()`）。派生历史保留文件块，不碰存储。
- **没有容量上限。** 日志长度、record 数量、store 占用的内存都没有边界。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁；`RecordStore`、`Record` 与每个导出类型都写了 JSDoc。
- `npm test`——`packages/**/tests/*.spec.ts` 下的 node:test 契约；本包契约覆盖提交、拒绝、脱离、派生、覆盖、替换区间、fork、注册表、事件与生命周期请求头。
- `package.json` 导出 `.` → `src/index.ts` 与 `./types` → `src/types.ts`；包根再导出全部类型与 `Record` 类，子路径则是 `RecordEventMap` 的声明合并入口。`cordis`、`@new-harness/brand` 与 `@new-harness/attachment` 是 peer dependency。
- record 是仓库里模型历史的事实来源：`@new-harness/llm` 接受已经构造好的 `LlmMessage[]`，由 loop 把 `deriveMessages()` 的输出映射过去。本包从不 import LLM 包。

这里的设计压力在于「发生了什么」和「模型看到什么」是两个问题。把两者放进一条日志再加一层派生表面，正是 fork、替换区间与 projection 覆盖能在不改写已提交历史的前提下成立的原因。

</details>
