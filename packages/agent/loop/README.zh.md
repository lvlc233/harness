---
description: "`ctx.agentLoop` 驱动工厂：把每一轮写进绑定 record 的 ReAct step 循环——section 组装、每步一次模型调用、工具执行、为未应答调用补 `isError` 结果，并在模型流失败或取消时只记一条带稳定码的 `assistant/attempt`。"
kind: "package-reference"
---

# @new-harness/loop

[English](README.md) | 中文

## 概述

`@new-harness/loop` 提供 `ctx.agentLoop`：一个 `AgentLoop` 服务，把 driver 工厂注册进 `ctx.agents`。带上 loop 绑定创建的每个 agent 都跑“轮”：一条用户输入变成 record 里的一条记录，然后进入 ReAct step 循环——组装材料、调模型；回复若请求工具，就写下 assistant 的 `toolCalls`、执行工具、把结果写回，再调一次模型。模型不再请求工具时这一轮结束；超过 `maxSteps`（默认 8）还没结束则以失败收场。模型流按事件消费：`text-delta` 与 `tool-call` 拼出回复，`done` 完成这一步，`error`/`aborted` 终止它——loop 只写一条带稳定码的 `assistant/attempt`（例如 `PROVIDER_ERROR: …` 或 `ABORTED: …`），再抛出保留 `failure` 的 `LlmError`。每一步的请求只在一个地方构造（`src/request.ts`）：从 record 派生历史、可选压缩、context 组装、`prepareCall()`，最后拼 system 消息。header 从这份请求压出来，带上模型路由、生效的生成参数与这一步实际声明的工具名，所以日志里留下了每步的工具面。agent 知道的一切都在绑定的 record 里：历史每步都从它重新派生，driver 里不缓存任何东西。本包刻意只有一条路径——不递归、没有子 agent、不重试、不压缩——要换组织方式就换一个 driver，而不是改这里。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 按依赖顺序挂载

`AgentLoop` 继承 Cordis 的 `Service`，把自己注册为 `ctx.agentLoop`，并声明 `static inject = ['agents', 'records', 'llm', 'context', 'tools']`，因此 Cordis 保证这些服务在 loop 构造之前已存在。挂载顺序仍值得写清楚：agent → record → llm → context → tools → loop。

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RecordStore from '@new-harness/record'
import LlmRegistry from '@new-harness/llm'
import ContextRegistry from '@new-harness/context'
import ToolRegistry from '@new-harness/tools'
import AgentLoop from '@new-harness/loop'

const ctx = new Context()
await ctx.use(AgentRegistry)   // ctx.agents: registry and driver factories
await ctx.use(RecordStore)     // ctx.records: the logs a turn writes into
await ctx.use(LlmRegistry)     // ctx.llm: provider routing and calls
await ctx.use(ContextRegistry) // ctx.context: sections, variables, tool schemas
await ctx.use(ToolRegistry)    // ctx.tools: declarations and execution
await ctx.use(AgentLoop)       // ctx.agentLoop: registers the loop driver factory
```

构造 `AgentLoop` 就把 driver 工厂注册到 `ctx.agents` 上；注册绑在 loop 服务的 fiber 上，所以卸载那条 fiber 之后 `create()` 退回 `AGENT_NO_DRIVER`。这个工厂就是普通的 `registerDriver` 注册，也就是说最后注册的工厂生效。

### 绑定 record 与模型路由

loop agent 的绑定就是它的 driver 负载。`record` 必须已经在 `ctx.records` 里存在，`route` 必须指向已注册的 provider。

```text
const record = ctx.records.create() // id is branded RecordId; a concrete id works too

const handle = await ctx.agents.create({
  driver: {
    record: record.id,
    route: { provider: 'my-provider', model: 'my-model' },
    controls: { reasoningEffort: 'high', maxTokens: 8192, temperature: 0.2, stop: ['END'] }, // 可选
    maxSteps: 8,             // optional; default 8
    maxParallelToolCalls: 4, // optional; default is the tools service default (10)
  },
})
```

创建 agent 之前先注册 provider（`ctx.llm.register('my-provider', makeProvider)`），或者挂载某个 provider 包。绑定在每一轮开始时读取并校验，而不是在 `create()` 时，所以 record 缺失或 route 畸形只让当轮以 `agent/error` 失败，driver 继续等下一条输入。`controls` 只放配置面显式给出的生成参数；每一步会 await `ctx.llm.prepareCall(route, controls)`，由后者在下面补上 provider 配置默认值与模型 `maxOutputTokens`。`stop` 是例外：它没有 provider / 模型默认层，只有调用方写进 `controls` 时才出现（loop 会把它校验为非空字符串数组）。调用方没设的字段不出现在 `controls` 里。

### 工具可见性

`LoopBinding.toolFilter` 过滤传给 context 组装的 schema，所以模式可以隐藏工具，而不只是拦截调用。标成 `deferred: true` 的工具在有人调用 `ctx.tools.activate(name)` 之前不出现在 `ctx.tools.schemas()` 里，因此未激活的 deferred 工具既不在组装出的请求里，也不在 `request/header.tools` 里；激活是注册表级的，不是按轮次的（见 `@new-harness/tools`）。

### 可重放的 turn/step 边界

每一轮都会在消息事件前后往绑定 record 里写生命周期事件：

```text
turn/start { input, source? }
user/message
step/start { index }        // index starts at 1
request/header { step, provider, model, reasoningEffort?, maxTokens?, temperature?, stop?, tools? }
assistant/message ...
assistant/attempt { step, outcome, error } // 每条失败/取消的模型流恰好记一条
step/end { index, toolCalls }
turn/end { steps, outcome } // completed | failed | cancelled
```

使用工具的一轮会在每次模型请求与工具批次前后重复 `step/start` / `step/end`。`request/header` 在 context 组装之后写，所以它的 `tools` 字段就是这一步实际声明的工具名，按 schema 顺序，包含 context 来源贡献的 schema；这一步没有任何工具时省略该字段。每一步都会重跑 `prepareCall()`，因此 header 同时记录这一步真正生效的 `reasoningEffort` / `maxTokens` / `temperature` / `stop`；值为空的字段不写，默认配置下事件仍是 `{ step, provider, model }` 形状。`prepareCall()` 是异步的，这里 await 它；当前它只合并静态目录，异步签名是为将来向适配器取精确能力预留调用点。恢复会话时绑定来自当前配置面，会写一条新 header，而不是沿用旧 header（DSH 的 waterfall 替换语义：header 是当步快照）。模型、工具或取消失败时仍会写 `turn/end`，结果为 `failed` 或 `cancelled`，所以重放能区分“未结束的一轮”和“已完成的一轮”。模型流本身以 `error` 或 `aborted` 结束时，loop 只写一条 `assistant/attempt`，`outcome` 为 `'failed' | 'cancelled'`，`error` 是 `<CODE>: <message>` 形状；随后的抛出在 `LlmError.failure` 里带同一个码，外层轮处理不再补第二条 attempt。这些事件只进日志，不投影进模型历史。

### 提供 context 与工具

一轮的请求由 `ctx.context` 组装，加上 context 层贡献的工具。注册一个 section 与声明一个工具，都足以改变模型看到的东西：

```text
ctx.context.registerSection({ name: 'persona', text: 'You are a careful coding agent.' })
ctx.context.registerVariable('workspace', '/repo')

ctx.tools.declare({
  name: 'read_file',
  description: 'read a text file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  execute(input) {
    return { content: `read:${(input as { path: string }).path}` }
  },
})
```

loop 把 `ctx.tools.schemas()` 当作调用方直接给出的工具声明传进 `assembly.tools`，自己不再声明任何工具。因此 context 的工具 schema 来源会与 `ctx.tools` 合并——两者重名会让那一轮的组装失败。

### 投递、取消、拆除

```text
handle.send({ content: 'read README.md and summarize it' })
await handle.whenIdle() // resolves when the turn settled; rejects with the turn's error

handle.cancel({ kind: 'user' }) // aborts the model call or tool batch in flight
await handle.dispose()         // aborts too, and the driver loop exits
```

输入按 handle 入队的顺序一条一条消费，所以第二轮的请求里已经带着第一轮的历史。`cancel()` 只中止进行中的工作——模型调用，或共用同一个信号的工具批；agent 自己的阶段处理会把这次中止变成 `agent/error` 并回到 `idle`，下一条输入开启新的一轮。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

loop 是 driver，不是调度器。它由 agent 运行时启动，只通过 `ctx` 服务与外界打交道：状态用 `ctx.records`，模型调用用 `ctx.llm`，请求材料用 `ctx.context`，执行用 `ctx.tools`。这样 agent 的契约不需要动——把这个文件换成图 driver 或批处理 driver 只是另一次 `registerDriver`，agent、record、llm、context、tools 一行都不用改。

### 轮与 step 循环

```text
user input ──> record: user/message
                   │
            each step (up to maxSteps):
                   ├─ host.takeInjected()     ──> string[]
                   ├─ buildRequest({ ctx, agentId, record, binding, injected, scopeKeys, signal })
                   │    ├─ record.deriveMessages() ──> LlmMessage[]
                   │    ├─ binding.compact（可选）
                   │    ├─ ctx.context.assemble({ agentId, recordId, messages, injected, tools })
                   │    ├─ await ctx.llm.prepareCall(route, controls, signal) ──> 本步生效的生成参数
                   │    │    （当步的 AbortController 先建好；取消这一轮
                   │    │      也会取消适配器的能力查询）
                   │    ├─ assembly.system + binding.systemPrompt ──> 首条 system 消息（为空时省略）
                   │    └─ ──> ChatRequest { route, messages, tools?, 生效的生成参数 }
                   ├─ requestHeader(request) ──> record: request/header { step, provider, model, reasoningEffort?, maxTokens?, temperature?, stop?, tools? }
                   ├─ ctx.llm.stream(request, { signal }) ──> events
                   ├─ no tool calls: record: assistant/message; turn ends
                   └─ tool calls:    record: assistant/message with toolCalls
                                     ctx.tools.execute(...) ──> record: tool/result per call
                                     next step
```

driver 不持有对话状态：`record.deriveMessages()` 是历史的唯一来源，所以第 *n* 步写下的工具结果，第 *n+1* 步的请求不用复制就能看到。`buildRequest()` 在补上 system 消息后原样使用 `assembly.messages`；loop 不额外插入自己的消息，step 循环也不再自己拼 system、messages 或 header。

### 流式输出

每一步消费 `ctx.llm.stream`，不再等完整回复。`text-delta` 会以 `loop/delta(agent, text)` 事件转发给增量 UI，同一批事件再聚合为一条 `assistant/message` 记录。`tool-call` 与 `done` 终止事件同样从流里收集；`error` 或 `aborted` 终止事件写一条带码的 `assistant/attempt` 并让该 step 失败。注册表保证流一定以终止事件结束，所以这一步不会等一个永远不来的结尾。record 与持久化格式不变。

### 失败记账

```text
for await (event of llm.stream(...)):
  text-delta -> 追加 text；emit loop/delta
  tool-call  -> 收集
  done       -> finishReason、usage
  error      -> 记 assistant/attempt { outcome: 'failed',    error: '<CODE>: <message>' }；抛 LlmError(failure)
  aborted    -> 记 assistant/attempt { outcome: 'cancelled', error: 'ABORTED: <message>' }；抛 LlmError(failure)
catch:
  若还没记过 attempt：从抛出的错误里记一条
  重新抛出
```

抑制重复的那面标记保证每条失败的流在 record 里恰好一条 attempt。工厂在流存在之前抛错时，从抛出的 `LlmError` 记一条，两条路径留下的形状相同。

### 压缩

`LoopBinding.compact` 在 `buildRequest()` 里、组装之前作用于派生历史；它可以返回值或 promise。它是可选的纯函数；loop 不决定压缩策略。`@new-harness/compaction-basic` 是一种实现。

### 工具失败补偿

`ctx.tools.execute()` 拒绝时——取消让整批 abort，或执行器自身抛错——record 里已经有一条请求了这些调用的 assistant 消息。留着不答会让下一次请求非法，所以 loop 为每个被请求的调用补一条 `tool/result`，`content` 为 `"tool execution failed: <detail>"`、`isError: true`，然后再把错误抛出。这一轮仍然失败——错误会走到 `host.fail()`——但日志保持可重放。

工具自身的失败不走这条路径：`execute()` 已经把它转成普通的 `isError` 结果，写回后这一轮继续。

### 绑定校验

`readBinding()` 只接受 `{ record, route, maxSteps?, maxParallelToolCalls? }`：record id 非空、route 对象的 `provider` 与 `model` 非空、两个可选上限为正整数。校验在每轮的 `try` 里运行，所以下面每条错误都会变成 `agent/error` 并让 agent 回到 `idle`，loop 本身继续取输入。

- `agent loop driver payload must be an object with { record, route }`
- `agent loop binding.record must be a non-empty record id`
- `agent loop binding.route must be an object with { provider, model }`
- `agent loop binding.route must contain non-empty provider and model strings`
- `agent loop binding.maxSteps must be a positive integer`
- `agent loop binding.maxParallelToolCalls must be a positive integer`
- `agent loop record "<id>" is not registered in ctx.records`

因为校验发生在写入用户消息之前，被这样拒绝的一轮不会在 record 里留下任何东西。

### 取消与拆除

`cancel(cause, keepInbox)` 忽略参数，只 abort 进行中的 `AbortController`。中止落在模型调用上时，流以 `aborted` 终止事件结束，loop 记一条 `outcome: 'cancelled'`、`error` 为 `ABORTED: …` 的 `assistant/attempt`，抛出后变成 `agent/error`；落在工具批上时，`ctx.tools.execute()` 拒绝，loop 为未应答的调用补 `isError` 结果，错误同样变成 `agent/error`。`dispose()` 关掉 driver 并同样 abort；loop 随后在下一次 `take()` 拒绝时退出。两个方法都不直接动 record。

### record 里有什么

一次带工具的完整轮，在日志里只有这几种形状：

```text
#0  user/message       'read README.md'
#1  assistant/message  '' with toolCalls [{ callId: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' }]
#2  tool/result        'read:README.md'
#3  assistant/message  'It documents the package.'
```

这一轮里的每次请求都从这份日志重建，日志也是一轮唯一的持久产物。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `AgentLoop` 服务与 driver 注册；`LoopDriver` 的绑定校验、轮/step 循环、终止事件处理、工具执行与错误补偿 |
| [`src/request.ts`](src/request.ts) | `buildRequest()`——唯一的请求构造点（历史转换、压缩、context 组装、`prepareCall()`、system 消息）——与 `requestHeader()`；`BuildRequestInput`、`BuiltRequest`、`RequestHeader` |
| [`src/types.ts`](src/types.ts) | `LoopBinding`：`record`、`route`、可选的 `maxSteps` 与 `maxParallelToolCalls` |
| [`tests/loop.spec.ts`](tests/loop.spec.ts) | 二十五条行为契约：轮与历史、绑定失败、provider 失败与稳定码、取消、拆除、ReAct 工具轮、`maxSteps`、注入、schema、每步工具面与请求形状 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制或设计出处时再读下面这些。

- [`src/index.ts`](src/index.ts)——driver：一个校验函数、一个运行循环、一个轮函数。
- [`src/request.ts`](src/request.ts)——一步的 `ChatRequest` 与 `request/header` 唯一的构造处。
- [`tests/loop.spec.ts`](tests/loop.spec.ts)——二十五条行为契约，由脚本化 provider 驱动，不联网。
- [`src/types.ts`](src/types.ts)——绑定的三个必填字段与两个可选字段。
- [`tmp/loop-demo.ts`](../../../tmp/loop-demo.ts)——一次可运行的 ReAct 轮：脚本化 provider、一个工具、不联网。

-----

<a id="model-experience"></a>
## 模型体验

本包发起一轮所需的每一次模型请求；请求的形状就是可观察的约定。

### 模型看到什么

每步一次请求：由 context section 拼出的首条 system 消息（`assembly.system` 为空时省略）、从 record 派生的历史、插在最后一条用户消息之前的注入文本，以及来自 context 组装的工具声明。工具调用以带 `callId` 的 `tool/result` 消息写回，请求它们的 assistant 消息带着 `toolCalls` 原样重放，所以模型下一步看得到自己上一步的计划。

### Token 影响

不统计、不截断、不摘要。每个工具 step 至少让历史增长两条事件，且每一步都整份重发，所以 token 开销随 step 数与 record 长度增长。`maxSteps` 限制的是 step 数，不是任何一次请求的大小。

### KV Cache 影响

system 消息每步重新组装，但只要 section 注册表与变量不变就逐字节相同，所以同一轮内请求前缀对缓存友好。历史在步与步之间只追加，注入内容插在最后一条用户消息之前而不是末尾，因此更早的前缀保持稳定。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前约定本身的约束，不是任务积压。

- **一次一轮，一个 driver。** 每个 agent 串行处理自己的 FIFO；没有跨轮并行、没有子 agent、没有扇出、没有递归。
- **不重试、不退避、不回退 provider。** 模型调用失败就这一轮失败；用户消息留在 record 里，重试等于再发一次并累积重复。失败码保留在 `assistant/attempt` 与 `LlmError.failure` 里，但 loop 从不重试。
- **没有上下文预算或压缩。** 每步都发送从 record 派生的完整历史；整条路径上没有窗口化、摘要或 token 记账。
- **增量是唯一的流式出口。** 文本增量以 `loop/delta` 发出；工具调用、usage 与终止事件只在 record 和最终的 step 结果里可见。
- **失败文本是 `<CODE>: <message>`。** `assistant/attempt.error` 是为重放准备的扁平字符串，不是结构化对象；结构化码在抛出的 `LlmError.failure` 里。
- **`maxSteps` 以错误结束这一轮。** 一直请求工具的模型会撞上 `agent loop exceeded maxSteps (N) without finishing the turn`；已经写下的部分历史会保留。
- **绑定校验是每轮做的，不是创建时。** 坏绑定在每条输入上都报 `agent/error`，而不是让 `create()` 失败。
- **driver 自己没有状态。** 没写进 record 的东西——包括还没被取走的注入——都找不回来；绑定同一条 record 的新 agent 从日志继续，但旧 agent 的内存上下文随之消失。
- **`request/header.tools` 只记名字。** 它保存这一步的工具名与 schema 顺序，不保存 schema 本身、说明或任何调用参数；要重放一步的确切工具面，需要声明而不只是日志。
- **补偿结果是合成的。** 工具批被 abort 时，`tool/result` 的文本是 `tool execution failed: <detail>`；真正的原因只在 `agent/error` 里可见，不在日志里。
- **没有持久化。** record 活在内存里的 `ctx.records`；loop 除这个服务外不写也不读别处。
- **最后注册的 driver 生效。** 如果别的包在 loop 之后注册了 driver 工厂，`create()` 会用那一个；loop 不检测也不报告这种冲突。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。
- `npx tsx tmp/loop-demo.ts`——打印一次脚本化 ReAct 轮的 record 事件、派生历史与 agent 阶段；不联网。

driver 刻意保持一条路径。加递归、加第二种模型调用形状或加压缩，意味着写另一个 driver 并注册它，而不是把这个文件撑大。上面描述的行为以二十五条契约测试为准。

</details>
