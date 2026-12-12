---
description: "`ctx.records` 背后的 `RecordStore` 服务：活跃的只追加 record 日志、经校验的无损 JSON 事件、折叠替换跨度并保留内容块（文本、assistant 推理、图片/文件引用）的模型历史派生，以及 fork。"
kind: "package-reference"
---

# @new-harness/record

[English](README.md) | 中文

## 概述

`@new-harness/record` 提供 `ctx.records`：一个 `RecordStore` 服务，拥有活跃的 `Record`。一条 record 是只追加的日志，里面的 event 经过校验且不可变，`seq` 连续无洞；每个 event 的负载都会被深拷贝并冻结，所以调用方事后怎么改都改不了已提交的历史。同一条日志通过折叠替换跨度派生出模型可见消息：一条 `compaction/prune` 或 `compaction/checkpoint` 事件用一条消息替换 `[startSeq, endSeq]` 跨度，这是 event 留在日志里却离开派生历史的唯一方式。record 还能 fork 出一条独立子 record 复制某段前缀。`user/message` 事件也可以带内容块，派生会保留它们：带图片或文件的一轮用户输入把附件交给派生历史，而不是压成一句说明。图片块存的是 `ImageAttachmentRef`，文件块存的是 `FileAttachmentRef`，都不是 base64 或文件字节：`appendUserMessage()` 只接受已存储的引用，内联图片在提交前即被拒绝；它还会校验文件引用（文件没有字节输入形状）。本包只在内存里存东西，不认识 agent、loop 或提供方。挂载服务只注册 `ctx.records`，不创建任何 record。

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

const record = ctx.records.create({ kind: 'memory' }, brandString<RecordId>('r1'))
// create() with no id allocates record-<n>; durability is mandatory and has no default
```

### 追加事件

```text
import type { CallId } from '@new-harness/record'

const cid = (raw: string): CallId => brandString<CallId>(raw)

await record.append('user/message', { content: 'hello' })
await record.append('assistant/message', {
  content: '',
  toolCalls: [{ callId: cid('call-1'), name: 'read', arguments: '{"path":"a.txt"}' }],
})
await record.append('tool/result', { callId: cid('call-1'), content: 'ok', isError: false })

record.seq          // 3
record.eventAt(1)   // the assistant event, or undefined
record.events()     // readonly RecordEvent[], frozen, in seq order
```

`append()` 是 `Promise<RecordEvent>`，**必须 `await`**：提交点只有一个——`Durability` 端口写入成功之后 event 才进入日志、才对 `events()` / `eventAt()` / `seq` 可见。写入失败时日志、`seq` 与文件都没有变：这条事件从未存在过，下一条 append 复用同一个 `seq`。提交在 record 内部串行执行，并发调用按到达顺序排队。`seq` 从 0 开始连续分配，另外打一个 `time` epoch 毫秒时间戳。负载必须能无损往返 JSON：`bigint`、函数、symbol、值为 `undefined` 的字段、非有限数、环、稀疏数组空洞，以及非普通对象（`Date`、`Map`、类实例）都会以 `record event data is not lossless JSON at <path>: <reason>` 被拒绝，而被拒绝的负载什么也不会提交。

除了三种消息事件，loop 还会写持久化生命周期事件：`turn/start { input, source? }`、`turn/end { steps, outcome }`、`step/start { index }`、`step/end { index, toolCalls }`、`tool/call { callId, name }`、`request/header { step, provider, model, tools?, estimatedInputTokens?, contextWindow?, estimate? }` 与 `assistant/attempt { step, attempt, provider, model, outcome, error?, errorDetail?, usage?, firstTokenMs?, durationMs? }`，以及调用方随消息带了判定时的 `mode/decided`。一次**真实 provider 调用**写一条 `assistant/attempt`（成功的调用也写），`provider` / `model` 是这次尝试真正落到的路由，fallback 后与这一步的 `request/header` 不同；`attempt` 是整条调用链里从 1 开始的序号，`outcome` 是 `completed` / `failed` / `cancelled`，`usage` 是 provider 报告的计量，`error` 是失败或取消时的单行 `<CODE>: <message>`，`errorDetail` 是 provider 的原文。`errorDetail` 只进日志：不投影、不参与估算，客户端只读 `error`，所以终止性的 `CONTEXT_WINDOW` 失败在 `error` 里保持稳定的 `CODE: TEXT`，原文留在 `errorDetail`。`durationMs` 是从那次尝试开始到终止事件的毫秒整数；`firstTokenMs` 是从开始到第一个非终止事件的毫秒整数，attempt 全程没有产出事件时省略。provider 根本没被构建出来的尝试不写这条事件。token 用量只记在 attempt 上：`assistant/message` 只有正文、工具调用与块，没有 `usage`。`request/header.tools` 按 schema 顺序列出这一步发给模型的工具名，这一步没有工具时省略该字段。header 也带这一步的输入估算：`estimatedInputTokens` 是总量，`estimate` 把它拆成 `text` / `files` / `tools` / `images` / `unknownImages` / `total`（四项已计数的分项之和等于 `total`，`unknownImages` 是没有图片估算口径覆盖的图片张数），`contextWindow` 是这份估算的分母——只有模型能力声明了窗口时才写。三个字段都是可选的，record 只把它们当普通数字存：不带它们追加的 header 保持旧形状，它们也都不改变模型看到的内容。生命周期事件只记步号，不再带构成模式的 `phase` / `node`；旧日志里多出来的这些字段不被读取。这些事件只进日志，不投影进模型历史，所以重放能重建 turn/step 边界，以及每一步的模型路由与工具面，而模型看到的内容不变。

`mode/decided` 记录这一轮为什么这样接：`{ mode?, active, switchedFrom?, provider?, model?, reason?, ms?, usage?, error? }`，写在 `turn/start` 之后、`user/message` 之前。`mode` 是判定给的方式，判定失败时省略；`active` 是这一轮实际开工的方式；`switchedFrom` 只在实际换过时出现，值是换之前的方式——「换没换」读这个字段，不比较 `mode` 与 `active`：换成判定的那个方式后两者相等，判定当前这种方式时两者也相等。`provider` / `model` 是判定那次调用落到的路由，判定在发出请求前就失败时省略；`ms` 与 `usage` 描述判定那次调用本身，不是这一轮模型的调用。`error` 表示这一轮没按判定开工：判定失败（`mode` 省略），或换方式失败（`mode` 保留、`active` 是留下的那个方式）。只有调用方把判定放进 `AgentInput.metadata` 的 `MODE_DECISION_KEY` 键时才有这条事件；排队执行、steering 注入与子代理都没有。读日志做界面回放的一方拿到的就是实时流里那份数据。

任务注册表还写两条后台任务生命周期事件：`job/start { id, kind, label, startedAt, tool? }` 与 `job/end { id, status, exitCode?, endedAt, detail? }`；`status` 是 `completed`、`killed` 或 `failed`。同一 id 只有 start、没有 end 表示结算没有被记录（进程在任务结束前退出）：读日志的一方必须把它保留为**不完整历史**，不能推断完成或失败，也不能重放。逐条输出不进 record——输出环只在宿主进程内存里。

检查点屏障失败**不再写事件**：提交点已经在 `append()` 上，失败当场抛出、堆栈就是现场，为一个不可能落盘的失败留痕没有意义。`checkpoint/failed` 的类型仍然导出（标了 `@deprecated`），旧日志照常可读。`tool/call { callId, name }` 在工具真正开始执行前写入：调用通过参数解析、scope 校验与 guards 之后由 tools 注册表追加，loop 在执行 `execute()` 之前把它 flush 到盘。它不投影进模型历史；恢复时靠它区分两种悬空调用。修复悬空工具调用时补的 `tool/result` 是普通结果事件（`isError: true`），因此派生历史、replay 与 UI 都按普通工具结果处理，不会自行重试调用：内容以 `TOOL_OUTCOME_UNKNOWN:` 开头表示调用有 `tool/call`（可能执行过，重试前要核实副作用），以 `TOOL_NOT_STARTED:` 开头表示调用从未开始（可以安全重试）。

### 派生模型历史

```text
import type { Message } from '@new-harness/record'

const messages: readonly Message[] = record.deriveMessages()
// [{ role: 'user', content: 'hello' },
//  { role: 'assistant', content: '', toolCalls: [...] },
//  { role: 'tool', callId: 'call-1', content: 'ok' }]
```

三种 event 类型会派生出消息；其他类型留在日志里、不进历史。替换事件是改变可见历史的另一种方式：它把一段跨度藏起来，把自己的消息放在跨度起点。

| Event 类型 | 派生出的消息 |
|---|---|
| `user/message`（可选 `blocks`） | `{ role: 'user', content }`，event 带块时一并带 `blocks` |
| `assistant/message`（可选 `blocks`） | `{ role: 'assistant', content }`，event 带 `toolCalls` 与 `blocks` 时一并带上 |
| `tool/result`（可选 `blocks`） | `{ role: 'tool', callId, content }`，event 带 `isError` 时补 `isError: true`，带 `blocks` 时一并带上 |

派生与回放共用同一个折叠：`deriveMessagesFromEvents(events)` 返回 `Message[]`，`deriveMessageEntries(events)` 返回 `{ message, seq }` 条目，其中 `seq` 是这条消息锚定的位置——消息事件是它自己的 seq，替换消息是跨度起点。`Record.deriveMessages()` 委托给同一个函数。

折叠的输入必须是**从 0 开始、seq 密排的前缀**：每个 event 都满足 `events[i].seq === i`，否则抛出 `deriveMessageEntries needs events that form a dense prefix starting at seq 0; events[i] has seq n`。不从 seq 0 开始的切片直接报错，不做重编号：替换的 `endSeq` 只在原始编号里才有意义。

替换是一条普通 event，负载里带 `replace: { startSeq, endSeq, message }`；`replace` 只允许出现在 `REPLACEMENT_EVENT_TYPES` 列出的类型上（`compaction/prune` 与 `compaction/checkpoint`，负载由压缩包声明）。折叠保证替换跨度诚实：

| 规则 | 行为 |
|---|---|
| 输出位置 | 替换消息出现在 `startSeq`，条目的 `seq` 就是 `startSeq`；该位置上的 event 自己不再派生消息。 |
| 被遮蔽区间 | `startSeq < seq <= endSeq` 的 event 不派生任何消息。 |
| 吸收 | 后一条替换的 `[startSeq, endSeq]` 包含前一条替换的跨度时，前一条不输出。反向（早的宽跨度包含晚的窄跨度）不构成吸收。 |
| 互不重叠 | 生效跨度不得相交；相交时抛出 `replacement events at seq A and seq B have intersecting spans [a..b] and [c..d]`。 |
| 跨度边界 | `startSeq <= endSeq`，且 `endSeq < 替换事件自身的 seq`。 |
| 消息形状 | 按 `Message` 联合校验：`tool` 必须带 `callId`，`user` 不得带 `toolCalls`，`assistant` 可以带 `toolCalls`。 |
| 不做配对校验 | 折叠从不把工具调用与结果配对；配对是写入端的不变量，折叠只保证跨度诚实。 |

`append()` 在写入前校验白名单与跨度/消息形状，不满足的替换不会进日志。生效跨度相交是折叠期错误而不是 append 错误：两条各自诚实的替换仍可能互相矛盾，折叠直接报错，不猜哪一条赢。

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

`assistant/message` 还可以在 `blocks` 里带推理块：`{ type: 'reasoning', text, signature? }` 保存模型在回复前给出的推理正文（Anthropic thinking 或 OpenAI 兼容的 `reasoning_content`）。推理块只在 `assistant/message` 上合法；`user/message` 与 `tool/result` 都拒绝它，`text` 必须非空，给出 `signature` 时也必须非空。派生按事件顺序保留它们，因此 assistant 历史可以回放推理块。

### 声明 event 类型

新增 event 类型靠声明合并，目标是拥有 `RecordEventMap` 的导出子路径 `@new-harness/record/types`，和 `tests/record.spec.ts` 对 `test/note` 做的一样：

```text
declare module '@new-harness/record/types' {
  interface RecordEventMap {
    'test/note': { text: string }
  }
}
```

声明之后，该类型在 `append()` 与 `events()` 里都能用。它不会派生消息，除非它是三种消息事件之一；要携带替换，还必须出现在 `REPLACEMENT_EVENT_TYPES` 里。压缩包用这条路径声明 `compaction/prune`、`compaction/checkpoint` 与 `compaction/failed`，其中只有前两个在白名单上。

### 替换一段历史

替换事件就是一条普通日志事件，负载里带 `replace`。追加它不删除任何东西：跨度里的 event 仍然留在 `events()` 和持久化日志里，变的只有派生历史。

```text
record.append('compaction/checkpoint', {
  replace: { startSeq: 0, endSeq: 9, message: { role: 'user', content: '<checkpoint>' } },
  trigger: 'pressure', turn: 1, step: 3, provider: 'p', model: 'm',
  historyBeforeTokens: 4200, historyAfterTokens: 300,
})

deriveMessageEntries(record.events())[0]  // { message: <checkpoint>, seq: 0 }
record.eventAt(5)                         // 被替换的 event 仍在日志里
```

派生每次调用都从整条日志重算，所以 fork、重启或重新读取都会从同一批 event 得到同一个视图。后一条替换覆盖整个更早跨度时吸收它；只与它部分相交时，折叠报错，而不是悄悄挑一个前缀。

### fork 一条 record

```text
const child = record.fork({ kind: 'memory' })      // copy every committed event
const partial = record.fork({ kind: 'memory' }, 0)   // copy seq 0 only; the boundary is inclusive

child.id                        // a fresh record-<n>
child.meta                      // { forkedFrom: 'r1', inheritedEventCount: n }
child.append('user/message', { content: 'child-only' }) // parent.seq unchanged
```

`fork(durability, boundary?)` 的第一个参数是新 record 的持久化契约，必填：父 record 的提交端口绑的是父 record 的存储位置，不能被新 record 继承。`fork()` 把前缀复制进一条新的独立 record，并把 `forkedFrom` 与 `inheritedEventCount` 记进它冻结的 `meta`。边界默认是最新一条 event，必须是已提交日志内的整数；空 record 在边界为 `-1` 或 `0` 时 fork 出空子 record。子 record 与父 record 不共享任何数组：fork 复制日志，往任何一边追加都碰不到另一边。

### 查找、列出与遗忘 record

```text
ctx.records.get(record.id)    // Record | undefined
ctx.records.list()            // readonly Record[], frozen, in creation order
ctx.records.remove(record.id) // drops the registry entry and detaches it; reads still work
ctx.records.adopt(record)     // register an existing record (write-ownership handover)
ctx.records.forget(record)    // drop the registry entry WITHOUT detaching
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

三个文件，三件事：store 拥有注册表，一条 record 拥有一个只追加日志，`types.ts` 拥有词汇。这个切分跟随两件必须解耦的事——已经提交的是什么（不可变、编号连续），以及模型能看见什么（靠折叠替换跨度派生）。派生是对已提交状态的纯读：本包从不构造请求，也从不联系提供方。

### 提交路径

```text
append(type, data): Promise<RecordEvent>      // queued on the record's serial chain
  -> snapshot(data): deep copy + freeze + reject anything JSON cannot round-trip
  -> assertMessageEventData(type, data): the three message events' current shape
  -> replacementOf(type, data, log.length): whitelist + span bounds + message shape
  -> event = Object.freeze({ seq: log.length, time: Date.now(), type, data })
  -> await durability.commit(event)            // the one and only commit point
  -> push event
  -> await store.publishAppend(record, event)  -> ctx.parallel('record/append', ...)
  -> return the frozen event
```

所有拒绝都发生在提交之前，所以一次失败的 append 不动 `seq`，也不发布任何东西。snapshot 是复制而不是信任调用方的对象：数组与普通对象逐层重建并冻结，这就是为什么调用方改自己传进来的对象改不动历史。

`Durability` 构造时必须显式给出，没有缺省：`{ kind: 'durable', commit }` 或 `{ kind: 'memory' }`。「忘了注册端口」不能被当成「纯内存」而静默丢掉持久化。提交端口连回滚都失败时抛 `RecordPoisonedError`，record 进入 poisoned 终态、拒绝继续追加——那是唯一的停止条件，且只在字节状态未知时触发。

通知不是提交：`publishAppend` 逐个监听者隔离派发（`ctx.emit` 会在第一个抛错的监听者处中断，后面的收不到），失败只发 `record/append-listener-failed` 并计入 `appendListenerFailures`，不让 `append` 拒绝——事件此时已经在文件与内存里。

`settled()` 等串行队列排空：旁路写入（任务生命周期、agent 间消息）允许不 await 自己的提交，但读方要按 `record.seq` 切「本轮新增了什么」时必须先等它，否则在飞的提交会让切点偏小。`rebind(store, durability)` 换归属与提交端口（写权交接），排在队列里：换之前入队的提交仍走旧端口。

### 派生历史

```text
deriveMessages()
  -> deriveMessagesFromEvents(this.log)
       -> require events[i].seq === i (a dense prefix from 0), otherwise throw
       -> read every replace on REPLACEMENT_EVENT_TYPES:
            drop a replacement whose span a later replacement contains (absorption)
            throw when two effective spans intersect
       -> walk seq 0..n-1:
            a replacement's startSeq emits its message and skips to endSeq + 1
            otherwise the three message events emit their built-in message
       -> freeze entries / messages
```

折叠是唯一的派生路径：`Record.deriveMessages()`、`deriveMessagesFromEvents()` 与 `deriveMessageEntries()` 读同一个函数，所以回放与向前的请求在「哪些 event 可见」上不可能分叉。日志始终是「发生了什么」的完整记录。

### 不变量

- 提交即写入：event 进入日志之前已经写成功，文件里没有「已提交但未落盘」的状态；去掉末尾半行后 `seq` 恰是 `0..n-1` 密排，洞构造不出来。
- `seq` 连续：event 编号 `0..n-1` 无空洞，且 `record.seq === record.events().length`。
- 已提交 event 与调用方脱离并冻结；`append()` 之后改原负载，读者看到的东西不变。
- 被拒绝的负载既不提交，也不发布。
- 每次返回的集合都是新的冻结数组；日志增长不会改变更早的 `events()` 或 `deriveMessages()` 快照。
- fork 复制日志数组，从不共享它，所以往子 record 追加碰不到父 record。
- 生效的替换跨度是诚实的：`startSeq <= endSeq < 事件自身 seq`，消息形状是一条 `Message`，生效跨度永不相交。

### 错误与消息

本包不声明错误码。每次拒绝都是一个普通 `Error`，消息固定；需要分支的调用方按文本匹配。

| 情形 | 消息 |
|---|---|
| 负载不是无损 JSON | `record event data is not lossless JSON at <path>: <reason>` |
| `fork()` 的边界超出已提交日志 | `fork boundary <boundary> is outside the committed log` |
| `create()` 的 id 已在注册表里 | `record "<id>" already exists` |
| 白名单之外的类型携带 `replace` | `record event type "<type>" must not carry replace; only compaction/prune, compaction/checkpoint may rewrite history` |
| 替换跨度不合契约 | `record <type> replace.endSeq <n> must be less than the replacement event seq <seq>`，以及 `replace.startSeq`/`replace.endSeq` 的整数与大小关系变体 |
| 折叠输入不是从 0 开始的密排前缀 | `deriveMessageEntries needs events that form a dense prefix starting at seq 0; events[<i>] has seq <n>` |
| 生效替换跨度相交 | `replacement events at seq A and seq B have intersecting spans [a..b] and [c..d]` |

JSON 路径之后的 `<reason>` 是 `non-finite number`、`unsupported bigint`、`unsupported function`、`unsupported symbol`、`cycle`、`sparse array hole`、`non-plain object`、`undefined value` 之一。路径是以 `data` 为根的点分路径，例如 `data.toolCalls[0].arguments`。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `RecordStore` 服务：`create`、`get`、`list`、`remove`、为 fork 服务的 `spawn`、可选的 `attachments()` 访问器、`publishAppend`、`ctx.records` 增强与默认导出 |
| [`src/record.ts`](src/record.ts) | `Record`：追加校验（拒绝内联图片、替换白名单/跨度/消息形状）、`appendUserMessage()` 归一、`deriveMessageEntries` / `deriveMessagesFromEvents`、`fork`，以及 `record/append` 事件声明 |
| [`src/types.ts`](src/types.ts) | `RecordId`、`RecordSeq`、`CallId`、`AssistantToolCall`、`MessageImageBlock`、`MessageFileBlock`、`MessageBlock`、`UserMessageImageInput`、`UserMessageFileInput`、`UserMessageBlockInput`、`UserMessageInput`、`Message`、`RecordEventMap`、`RecordEventType`、`RecordEvent`、`ReplacementData`、`REPLACEMENT_EVENT_TYPES`、`RecordMeta` |
| [`tests/record.spec.ts`](tests/record.spec.ts) | 行为契约：提交、拒绝、脱离、派生（含附件引用的用户内容块）、替换折叠（C1-C7、C4b、C5）、悬空工具调用修复、fork、注册表、事件与生命周期请求头 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要下面的机制时再读这些。

- [`src/record.ts`](src/record.ts)——无损 JSON 快照校验、替换折叠、三个内置消息形状、悬空调用修复与 fork 都在一个文件里。
- [`src/types.ts`](src/types.ts)——词汇表，包括可合并扩展的 `RecordEventMap` 与 `REPLACEMENT_EVENT_TYPES` 白名单。
- [`tests/record.spec.ts`](tests/record.spec.ts)——契约；里面的 `test/note` 增强就是新增 event 类型的完整示例。
- [`../../agent/loop/src/index.ts`](../../agent/loop/src/index.ts)——把派生消息映射到 `@new-harness/llm` 消息形状的调用方。

-----

<a id="model-experience"></a>
## 模型体验

本包紧挨在模型请求的上游，但从不构造请求。`deriveMessages()` 是它唯一的模型向表面，是否转发由调用方决定。

### 模型看到什么

可能是派生的那个数组，而且只能经由调用方。一条派生 `Message` 带 `role` 与 `content`；user 消息还可能带 `blocks`（文本加已存储的图片/文件引用），assistant 消息可能带 `toolCalls`（`callId`、`name`、`arguments`）与 `blocks`（推理块加图片引用），tool 消息带 `callId` 与可选的 `isError`。record 不加系统提示词、不加封装、不加编号、不在消息之间加分隔：派生数组就是按 `seq` 顺序折叠出来的 event。没有内置消息形状的 event 模型看不到，生效替换跨度里的每个 event 也看不到。

### Token 影响

本包不产生也不计量。record 不统计、不估算、不截断、不摘要；每个已提交 event 都留在内存里，每个可见 event 无论多长都会进派生数组。到模型手里的文本就是当初提交的文本，或替换消息里的文本。

### KV Cache 影响

间接。`deriveMessages()` 每次调用都从日志重算，对同一条日志返回同一序列，因此只在末尾追加的调用方交给模型的是稳定前缀。追加一条覆盖前缀的替换，会从下一次调用起改变可见前缀。本包自己不缓存任何东西，也不持有提示词状态。

<a id="known-limitations"></a>
## 已知限制

这些是当前约定本身的约束，不是任务积压。

- **本包不碰文件。** 持久化由构造时给的 `Durability` 端口提供（JSONL 后端在 `session-persistence-jsonl`）；`{ kind: 'memory' }` 的 record 寿命等于 store 和进程的寿命，重启后无法回放。
- **校验是结构性的，不是语义性的。** 任何带声明键的普通对象都会被接受；`tool/result` 指名一个不存在的 `callId` 照样提交成功，折叠也从不把调用与结果配对。配对是写入端的不变量。
- **没有删除。** 只追加：event 留在日志里、留在 `events()` 里，日志永不缩短。替换只是让它的跨度从派生历史里消失。
- **替换跨度在折叠时校验。** `append()` 拒绝坏跨度与坏消息形状，但两条各自诚实的替换仍可能相交；折叠此时抛错并点名两个事件的 seq，而不是挑一个前缀。
- **折叠需要从 seq 0 开始的完整前缀。** `deriveMessagesFromEvents()` 拒绝不从 seq 0 开始的切片，因为替换的 `endSeq` 只在原始编号里才有意义。
- **新增 event 类型必须走 `/types` 子路径。** `RecordEventMap` 声明在 `src/types.ts`，该文件导出为 `@new-harness/record/types`；对包根做声明合并到不了这里，因为包根只是再导出这个接口。携带 `replace` 的类型还必须列进 `REPLACEMENT_EVENT_TYPES`。
- **错误不带 code。** 调用方必须匹配消息文本，文本是稳定的但不可机器识别。
- **`time` 是挂钟时间。** 同一毫秒提交的两条 event 共享时间戳；`seq` 是唯一的顺序依据。
- **图片块是附件引用。** 事件里不存图片字节；内联 base64 完全不被接受（先用 `ctx.attachments.put()` 存字节），要读回字节需要附件 provider。
- **只写引用块与 assistant 推理块。** `user/message`、`assistant/message` 与 `tool/result` 都可以带 `blocks`，但三者上的内联图片都会被拒绝，推理块只在 `assistant/message` 上被接受。loop 写 assistant 块时按推理、文本、图片引用的顺序排，工具返回的图片引用原样透传。
- **文件块只是引用。** 文件没有内联字节形状，record 里也没有归一上传路径：`appendUserMessage()` 只校验引用形状并拒绝半截引用，存字节仍是调用方的事（`ctx.attachments.putFile()`）。派生历史保留文件块，不碰存储。
- **没有容量上限。** 日志长度、record 数量、store 占用的内存都没有边界。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁；`RecordStore`、`Record` 与每个导出类型都写了 JSDoc。
- `npm test`——`packages/**/tests/*.spec.ts` 下的 node:test 契约；本包契约覆盖提交、拒绝、脱离、派生、替换折叠（C1-C7、C4b、C5）、悬空工具调用修复、fork、注册表、事件与生命周期请求头。
- `package.json` 导出 `.` → `src/index.ts` 与 `./types` → `src/types.ts`；包根再导出全部类型与 `Record` 类，子路径则是 `RecordEventMap` 的声明合并入口。`cordis`、`@new-harness/brand` 与 `@new-harness/attachment` 是 peer dependency。
- record 是仓库里模型历史的事实来源：`@new-harness/llm` 接受已经构造好的 `LlmMessage[]`，由 loop 把 `deriveMessages()` 的输出映射过去。本包从不 import LLM 包。

这里的设计压力在于「发生了什么」和「模型看到什么」是两个问题。把两者放进一条日志再加一层派生表面，正是 fork 与替换跨度能在不改写已提交历史的前提下成立的原因。

</details>
