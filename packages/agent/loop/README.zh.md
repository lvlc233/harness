---
description: "`ctx.agentLoop` 驱动工厂：把绑定的 Agent 模式组织方式（single / tool-loop / sequence）执行进绑定 record——section 组装、每步一次模型调用、工具执行、为未应答调用补 `isError` 结果、每次真实 provider 调用一条 `assistant/attempt`（成功也记），带真实路由、结局、usage 与整数计时 `firstTokenMs` / `durationMs`，以及每步一条让模型可见请求可从日志重建的 `request/snapshot`。"
kind: "package-reference"
---

# @new-harness/loop

[English](README.md) | 中文

## 概述

`@new-harness/loop` 提供 `ctx.agentLoop`：一个 `AgentLoop` 服务，把 driver 工厂注册进 `ctx.agents`。带上 loop 绑定创建的每个 agent 都跑“轮”：一条用户输入变成 record 里的一条记录，然后按模式的组织方式推进——`single` 只发一次不声明工具面的模型请求；`tool-loop` 组装材料、调模型，回复若请求工具，就写下 assistant 的 `toolCalls`、执行工具、把结果写回，再调一次模型；`sequence` 按声明的阶段顺序组合这两者。`single` 下模型仍然请求工具就失败关闭；没有内置的 step 上限，`tool-loop` 一直推进到模型不再请求工具，或这一轮被取消/失败。模型流按事件消费：`text-delta` 与 `tool-call` 拼出回复，`done` 完成这一步，`error`/`aborted` 终止它——每次真实 provider 尝试（成功、失败或取消）写一条带真实路由、结局、usage 与注册表测得的整数计时 `firstTokenMs` / `durationMs` 的 `assistant/attempt`，失败的逻辑调用再抛出保留 `failure`（含稳定码，例如 `PROVIDER_ERROR: …` 或 `ABORTED: …`）的 `LlmError`。每一步的请求只在一个地方构造（`src/request.ts`）：从 record 派生历史、context 组装、`prepareCall()`，最后拼 system 消息。从这同一份请求压出两个同源事件：`request/header` 带模型路由、生效的生成参数与这一步实际声明的工具名；`request/snapshot` 只带 record 派生不出来的输入——最终 system 文本、本步注入、通过图片预算的张数、完整工具 schema，以及组装出的 sections/variables——加上这些内容的 canonical sha1。历史消息不进快照：它们每步都由 record 重新派生，压缩写入的替换事件也在其中。`replayRequests()` 把一条 record 的事件读回成每步一条 `{ step, hash, snapshot, request }`：用 record 派生的历史、快照输入，以及 header 里的路由与生成参数把请求重建出来，所以「模型看到什么」可以拿日志核对，而不是只能信。llm 层保持纯粹：它只收 `ChatRequest`，不知道 session 的存在。agent 知道的一切都在绑定的 record 里：历史每步都从它重新派生，driver 里不缓存任何东西。本包只负责执行一种组织方式、并按模式反应——不递归、没有子 agent、除上下文窗口溢出的单次重试外不重试——压缩由 `loop/before-step` 的监听方负责（写替换事件进 record）——要改变能力怎么组织就写另一个模式，而不是另写一个 driver。绑定还可以带一个可变的 `selection`（provider / 模型 / 会话级推理力度）：loop 在**每次请求**构造前重读它，所以切换从下一次请求生效，正在流式执行的请求保持启动时的选择。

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

### 绑定 record、模型路由与模式

loop agent 的绑定就是它的 driver 负载。`record` 必须已经在 `ctx.records` 里存在，`route` 必须指向已注册的 provider，`mode` 是这一轮要执行的 Agent 模式契约。

```text
const record = ctx.records.create() // id is branded RecordId; a concrete id works too

const handle = await ctx.agents.create({
  driver: {
    record: record.id,
    route: { provider: 'my-provider', model: 'my-model' },
    mode: await loadMode(home, 'react'), // 必填：由调用方显式解析
    controls: { reasoningEffort: 'high', maxTokens: 8192, temperature: 0.2, stop: ['END'] }, // 可选
    maxParallelToolCalls: 4, // optional; default is the tools service default (10)
    imageTokenBudget: 4096,  // optional; default DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET (4096 tokens)
    imageBytesBudget: 8 * 1024 * 1024, // optional byte fallback; default DEFAULT_IMAGE_REQUEST_BYTES_BUDGET (8 MiB)
  },
})
```

`mode` 是必填的 `@new-harness/mode` 契约，不是 preset 或 skeleton：它声明能力类型、一种组织方式与默认策略，从不出现 provider、模型名或工具名。调用方按 home 解析后显式传入（组装层 `@new-harness/base`、子 agent provider）；绑定不带 `mode` 时当轮以 `agent/error` 失败——loop 不替调用方选缺省模式。loop 每轮校验模式并调用 `assertOrganizationCapabilities()`：`tool-loop` 模式没声明 `tools` 能力、或 `single` 模式把 `tools` 声明为必需，都会在任何模型调用之前失败。声明为 `required: true` 的能力还会对照已挂载的 service 检查（`model`、`tools`、`attachments`、`approval`、`sandbox`）；缺一个就失败关闭，而不是带着缺口跑。`sequence` 的各个阶段共用同一份 record。

创建 agent 之前先注册 provider（`ctx.llm.register('my-provider', makeProvider)`），或者挂载某个 provider 包。绑定在每一轮开始时读取并校验，而不是在 `create()` 时，所以 record 缺失或 route 畸形只让当轮以 `agent/error` 失败，driver 继续等下一条输入。`controls` 只放配置面显式给出的生成参数；每一步会 await `ctx.llm.prepareCall(route, controls)`，由后者在下面补上 provider 配置默认值与模型 `maxOutputTokens`。`stop` 是例外：它没有 provider / 模型默认层，只有调用方写进 `controls` 时才出现（loop 会把它校验为非空字符串数组）。调用方没设的字段不出现在 `controls` 里。

`selection` 是运行时切换用的同一个对象（组装层持有并原地更新——`Harness.selectModel()` 就是这样做的）：`{ provider, model, reasoningEffort? }`，不是 `route` 的副本。loop 在每一步构造请求前重新读一次，所以切换从下一次请求生效；正在流式执行的那一步已经用启动时的选择构造好请求，不受影响。`selection.reasoningEffort` 只在会话级显式选择后覆盖 `controls.reasoningEffort`，省略时仍走绑定与 provider 默认值。`selection` 形状不合法时，下一轮以 `agent/error` 失败，而不是悄悄退回固定 `route`。

`imageTokenBudget` 限制一次请求最多内联多少图片，按估算的视觉 token 计——只对有 `width`/`height` 的引用有效。它缺省是 `DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET`（4096），且必须是正整数。每张图的估算按 provider 选口径：`estimateImageTokensFor(route.provider, ref)` 对 `openai`/`deepseek` 用 OpenAI 兼容的 low/high 公式，对 `anthropic` 用 `ceil(w × h / 750)`，其余回落到 512 分块 × 85；这些数值是本地预算的启发式，不是 provider 账单。没有尺寸的图片（旧日志，或附件包读不出文件头）估算不出来，回落到 `imageBytesBudget`：缺省 `DEFAULT_IMAGE_REQUEST_BYTES_BUDGET`（8 MiB 解码后字节），同样必须是正整数。两套预算互相独立：有尺寸的图片只消耗 token 预算，无尺寸的图片只消耗字节预算。图片只在压缩与 context 组装之后才解析，所以预算只作用于真正发出去的请求，从不作用于 record——见[图片与每请求预算](#图片与每请求预算)。

### 工具可见性

`LoopBinding.toolFilter` 过滤传给 context 组装的 schema，所以调用方可以隐藏工具，而不只是拦截调用。schema 解析与执行都只认 `agent.scope`：agent 持有的那个 `Scope` 对象，没有另一份 key 列表。声明在 agent 自己域或祖先域里的工具可见，兄弟 agent 的工具不可见，全局层始终可见——域链是唯一的权威。

标成 `deferred: true` 的工具在有人调用 `ctx.tools.activate(name)` 之前不出现在 `ctx.tools.schemas()` 里，因此未激活的 deferred 工具既不在组装出的请求里，也不在 `request/header.tools` 里；激活是注册表级的，不是按轮次的（见 `@new-harness/tools`）。

### 图片与每请求预算

图片在 record 里只是附件引用，预算在组装请求时生效。`buildRequest()` 只处理 **user** 消息里的引用：tool 结果与 assistant 回复也可能带图片引用，但它们从不内联——适配器把那些映射成确定性文本占位 `[image <id>]`，也不消耗请求预算。

对 user 图片，它按消息顺序一张张判定，停在第一张超预算的图片上；之后的图片连字节都不读。带 `width`/`height` 的引用用 `estimateImageTokens()`（512×512 分块 × 85 token，由 `@new-harness/attachment` 导出）估算；没有尺寸的引用按解码后字节计，并在判定时读字节。两套总量都没超时，每张都按存储内容内联成 `{ mediaType, data }`。超预算时保留放得下的最长前缀，其余从最后一张开始换成占位文本：

```text
[image omitted: <name 或 id>, ~<tokens> tokens, budget <token 预算> tokens]
[image omitted: <name 或 id>, <size> bytes, budget <字节预算>]   // 没有尺寸的图片
```

有展示名时用名字，没有就用引用 id。占位只存在于发出去的请求里：record 与 `request/snapshot` 仍然只有引用（外加 `imageKept` 张数与生效预算），`replayRequests()` 需要调用方给出 `images` 字节才能重建同样的「内联/省略」划分。

文件块单独处理，从不进图片预算。请求离开 `buildRequest()` 之前，每个 **user** 的 `{ type: 'file', attachment }` 块都会被改写成文本块 `[file <name>]`（没有名字时退 `[file <id>]`）；loop 根本不读文件字节。tool/assistant 的文件块留给适配器施加同一占位，因此一份文件在提示词里只占这一行标签。

### 会话 token 预算

`LoopBinding.budget` 是可选的、由调用方持有的状态对象：`{ limits?: { maxInputTokens?, maxOutputTokens?, maxTotalTokens }, used: { inputTokens, outputTokens } }`。loop 不创建也不持久化它；组装层持有它、在 resume 时按 record 重建 `used`，并可在运行时改 `limits`（两步之间的 `setBudget()` 从下一次检查生效）。

检查发生在两处。每一步入口（写完 `step/start`、构造请求之前）比较 `used` 与 `limits`；任一上限已超就带着 `budget exceeded: …` 失败，不构造请求、不调模型。每次真实 provider 尝试一结束就把它的 `usage` 计入（成功、失败、取消都算，重试与 fallback 的每一跳各算一次），调用结束后再检查；超限时本轮失败——不写 `assistant/message`、不执行工具、不再发下一步请求——但那条 `assistant/attempt` 仍是 `completed` 并带 usage，因为这次调用确实发生了。

语义：预算是**会话累计**（所有已记录的 `assistant/attempt` usage，含失败与取消的尝试），比较是严格的——累计恰好等于上限放行，只有 `>` 才失败。缺失 `usage` 从不猜：那次尝试不计入，因此从不报 usage 的 provider 无法被预算约束。`maxInputTokens`/`maxOutputTokens` 是可选的单侧门；`maxTotalTokens` 必填。错误点名每个超限分量，例如 `budget exceeded: total 1200/1000` 或 `budget exceeded: input 800/700, total 1200/1000`。resume 会在第一次请求前重新检查重建的累计，所以已经超预算的会话会直接拒绝运行。

### 可重放的 turn/step 边界

每一轮都会在消息事件前后往绑定 record 里写生命周期事件：

```text
turn/start { input, source? }
user/message
step/start { index } // index starts at 1
request/header { step, provider, model, reasoningEffort?, maxTokens?, temperature?, stop?, imageTokens?, imageTokenBudget?, imageBytesBudget?, tools?, estimatedInputTokens, contextWindow?, estimate }
request/snapshot { step, hash, snapshot? }
assistant/attempt { step, attempt, provider, model, outcome, error?, usage?, firstTokenMs?, durationMs? } // 每次真实 provider 调用一条，成功也记
assistant/message { content, toolCalls?, blocks? }
step/end { index, toolCalls, outcome?, error? } // 请求构造失败或被模型截断时带 outcome/error
turn/end { steps, outcome } // completed | failed | cancelled
```

使用工具的一轮会在每次模型请求与工具批次前后重复 `step/start` / `step/end`。`request/header` 在 context 组装之后写，所以它的 `tools` 字段就是这一步实际声明的工具名，按 schema 顺序，包含 context 来源贡献的 schema；这一步没有任何工具时省略该字段。每一步都会重跑 `prepareCall()`，因此 header 同时记录它给出的 `reasoningEffort` / `maxTokens` / `temperature` / `stop` **准备值**（不是 wire 请求体：适配器可能补 provider 缺省值，如 Anthropic 在缺省时补 `max_tokens: 4096`，也可能丢掉 API 不接受的参数，如 thinking 开启时的 `temperature`）；值为空的字段不写，默认配置下事件仍是 `{ step, provider, model }` 形状。这一步至少内联了一张可估算的图片时，header 还会带 `imageTokens`：对真正进入请求的图片逐张 `estimateImageTokensFor(route.provider, ref)` 后求和（被省略的不计；一张都估算不出时整项省略）。它是预算估算，不是 provider 的计费 token 数。每一步还会把自己的输入估算记进 header：`estimatedInputTokens` 是总量，`estimate` 是 `@new-harness/llm-token-meter` 的分项（`text` + `files` + `tools` + `images`，`unknownImages` 计没有图片估算口径覆盖的张数），`contextWindow` 是 `prepareCall()` 从模型能力解析出的窗口——适配器没有声明时省略。图片预算算出的 `imageTokens` 作为本次请求的图片总量（不是每张的平均）传给这份估算。估算只测量：截断与请求内容都不读它；压缩监听方可以把 header 里的估算当作压力输入。`prepareCall()` 是异步的、这里 await 它，因为模型能力（也就包括 `contextWindow`）来自那里。恢复会话时绑定来自当前配置面，会写一条新 header，而不是沿用旧 header（header 是当步快照，配置重解析后替换）。绑定带 `selection` 时，header 里的 `provider`/`model` 就是这一步生效的会话选择。模型、工具或取消失败时仍会写 `turn/end`，结果为 `failed` 或 `cancelled`，所以重放能区分“未结束的一轮”和“已完成的一轮”。模型流本身以 `error` 或 `aborted` 结束时，loop 只写一条 `assistant/attempt`，`outcome` 为 `'failed' | 'cancelled'`，`error` 是 `<CODE>: <message>` 形状；终止事件带的 `usage` 也一并落进 attempt（失败/取消同样花了 token）；`firstTokenMs` 与 `durationMs` 原样拷自注册表报告，全程没有事件的 attempt 只有 `durationMs`；随后的抛出在 `LlmError.failure` 里带同一个码，外层轮处理不再补第二条 attempt。这些事件只进日志，不投影进模型历史。`buildRequest()` 本身抛出时（context 组装、`prepareCall()` 或附件解析失败）没有模型尝试，这一步用 `step/end { index, toolCalls: 0, outcome: 'failed' | 'cancelled', error: '<CODE>: <message>' }` 收尾；成功步保持旧的 `{ index, toolCalls }` 形状。

### 请求前事件与溢出事件

请求路径上有两个 cordis 事件，它们都不是 record 事件。

`loop/before-step` 在预算门之后、`checkpoint('step')` 之前发出，负载是 `{ record, step, turn, route, controls?, signal }`。loop 等所有监听方完成后才组装请求，所以监听方（压缩服务就是这样）写进 record 的替换事件会改变这一步发出去的历史；改历史的监听方与读历史的请求不会交错。

`loop/context-overflow` 在流的终止事件是 `CONTEXT_WINDOW`、且本步还没重试过时发出，负载是同样的字段外加 `failure: { code: 'CONTEXT_WINDOW', message }`。监听方返回 `true` 表示已经释放了空间；只有这时 loop 才重建请求再发一次。重试复用本步的注入文本（只取一次）与同一个 `AbortController`；每次真实调用仍各写一条 `assistant/attempt`，编号跨重试连续递增，`step/end` 只在最终结局写一次。

救不回的溢出对用户只有一段常量文本：`CONTEXT_WINDOW_FAILURE_TEXT`，由 loop 定义。失败的溢出尝试写 `assistant/attempt.error = 'CONTEXT_WINDOW: <TEXT>'`，provider 原文进只落日志的 `errorDetail`；重试用尽后 `step/end.error` 是同一个 `CONTEXT_WINDOW: <TEXT>`，最终 `LlmError` 的 message 就是 `<TEXT>`，因此 `agent/error` 与 SSE 都只带稳定文本，provider 原文留在日志里。这段文本只由 loop 写一次，与压缩是否挂载无关。

### 请求快照

`request/snapshot` 与 `request/header` 同位置、从同一份请求压出，只记 record 重建不出来的输入：最终 `system` 文本、本步的 `injected` 文本、通过图片预算的 user 图片张数（`imageKept`）、这一步完整的 `tools` schema，以及组装出的 `context.sections` / `context.variables`。历史消息刻意不存——loop 每步都从 record 重新派生它们，再存一份等于把整段对话复制进日志的每一步。路由与 `prepareCall()` 结果只留在 `request/header`；一条 header 加一条 snapshot 正好等于一次 `ChatRequest`。这一步有 user 图片引用时，header 还记准备好的 `imageTokenBudget` / `imageBytesBudget`，因为占位文本要写出这两个数字。

`hash` 是快照按 canonical 规则（键排序）序列化后的 SHA-1，每步都写。它与上一条 `request/snapshot` 的 hash 相同时省略 `snapshot`，沿用旧内容——因为 hash 只覆盖重建不出来的输入，历史增长不会改变它，所以一次普通的工具轮只在第一步存快照，后面每步只写一条 hash。system 变化、出现新注入或工具面变化会让 hash 不同，从而写一份新的全量快照。去重从 record 自身读上一条 hash，不在 driver 里存状态。

`replayRequests(record.events())` 重建每一步：用 driver 同一个 `deriveMessagesFromEvents()` 折叠出这一步之前的历史，所以压缩写入的替换事件同样参与重建；按 `ctx.context.assemble()` 的规则把注入插在最后一条 user 消息之前，user 文件块换成确定性标签，再加上快照的 `system`、`tools` 与 header 的路由、生成参数。它每步返回 `{ step, hash, snapshot, request }`，并在过程中核对每个 hash：日志被改过或序列化规则不一致会直接报错，而不是给出一份看着像的请求。入口还会查已删除的嵌套字段 `snapshot.compacted`，命中即报错，不重放旧形状。`replayRequests(record.events(), { images })` 还会用快照里的 `imageKept` 与 header 预算重放图片解析：保留的 user 图片从 `refId → 字节` 映射内联，其余生成同样的 `[image omitted: …]` 文本，因此重建请求与脚本化 provider 真正收到的请求逐字段相等（契约测试覆盖文本、工具、文件与图片步）。不给 `images` 时重建保留附件引用，保持纯函数、同步、不读盘。

`@new-harness/session-projection` 因此把 `request/snapshot` 从 `TurnSummary.events` 里过滤掉：它是审计与重建材料，UI 的事件切片不需要它，否则每步快照会把模型可见输入再带一遍。record 里仍然保留。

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

一轮开始时读绑定与模式。`binding.mode.organization` 决定 step 序列：`single` 只跑一个不声明工具面的 step；`tool-loop` 重复 step 直到模型不再请求工具；`sequence` 按声明的阶段顺序执行，共用同一条 record。每个 step 都走同一条路径：

```text
user input ──> record: user/message
                   │
            each step (organization decides how many):
                   ├─ host.takeInjected()     ──> string[]
                   ├─ ctx.parallel('loop/before-step', { record, step, turn, route, controls?, signal })
                   │    （等所有监听方完成；压缩监听方在这里写替换事件）
                   ├─ buildRequest({ ctx, agentId, record, binding, injected, scope, signal, allowTools })
                   │    ├─ record.deriveMessages() ──> LlmMessage[]（折叠替换跨度）
                   │    ├─ ctx.tools.schemas(binding.toolFilter, scope) ──> ToolSchema[]
                   │    ├─ ctx.context.assemble({ agentId, recordId, messages, injected, tools })
                   │    ├─ await ctx.llm.prepareCall(route, controls, signal) ──> 本步生效的生成参数
                   │    │    （当步的 AbortController 先建好；取消这一轮
                   │    │      也会取消适配器的能力查询）
                   │    ├─ assembly.system + binding.systemPrompt ──> 首条 system 消息（为空时省略）
                   │    └─ ──> ChatRequest { route, messages, tools?, 生效的生成参数 }
                   ├─ requestHeader(request) ──> record: request/header { step, provider, model, reasoningEffort?, maxTokens?, temperature?, stop?, imageTokens?, tools?, estimatedInputTokens, contextWindow?, estimate }
                   ├─ requestSnapshotEvent(record, built) ──> record: request/snapshot { step, hash, snapshot? }
                   │    （snapshot = system、injected、imageKept?、tools、context；非派生输入不变时只写 hash）
                   ├─ ctx.llm.streamResolved(request, { signal, onAttempt }) ──> events
                   │    （终止事件是 CONTEXT_WINDOW ⇒ ctx.serial('loop/context-overflow')；
                   │      监听方返回 true ⇒ 重建请求重试一次，否则以稳定文本失败）
                   ├─ no tool calls: record: assistant/message; turn ends
                   └─ tool calls:    record: assistant/message with toolCalls
                                     ctx.tools.execute(calls, { scope: agent.scope }) ──> record: tool/call per call, then tool/result per call
                                     next step
```

driver 不持有对话状态：`record.deriveMessages()` 是历史的唯一来源，所以第 *n* 步写下的工具结果，第 *n+1* 步的请求不用复制就能看到。`buildRequest()` 在补上 system 消息后原样使用 `assembly.messages`；loop 不额外插入自己的消息，step 循环也不再自己拼 system、messages、header 或快照。快照只记重建不出来的输入，所以 `replayRequests()` 可以靠「这一步之前的事件重新派生历史 + 快照输入」把每一步请求重建出来。

图片块是组装之后唯一的额外一步：record 的图片块带 `ImageAttachmentRef`，`buildRequest()` 在请求交给适配器之前，通过 `ctx.attachments.read()` 把 **user** 消息里的每个引用解析成内联 `{ mediaType, data }` 块。tool 结果与 assistant 回复保留引用：适配器把它们映射成确定性文本占位 `[image <id>]`，所以 base64 不会到达那些 wire 形状只有文本的角色。解析发生在组装之后，所以事件与快照都不会出现图片字节；消息里没有引用时这一步不碰 `ctx.attachments`，而没有挂附件服务却遇到引用时，这一步以点名 `ctx.attachments` 的错误收场，不会静默丢掉图片。引用是增量读取的，这一步的预算会让读取停下来：所有 user 图片块都经过 `resolveAttachmentImages()`，有尺寸的带上 `binding.imageTokenBudget`（缺省 `DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET`），无尺寸的带上 `binding.imageBytesBudget`（缺省 `DEFAULT_IMAGE_REQUEST_BYTES_BUDGET`）；它保留放得下的最长前缀，把其余从最后一张开始换成 `[image omitted: …]` 文本块。token 一侧用 `estimateImageTokensFor(route.provider, ref)`（provider-aware 的本地启发式，不是 provider 账单），真正内联的图片估算和写进 `request/header.imageTokens`。省略与否按估算（或真正读到的字节）判定，而不是整份存储。

一轮的 `user/message` 走 `record.appendUserMessage()`，不走同步 `append()`：异步写入才做内联图片到附件引用的归一，纯文本轮也走同一条路径。`user/message` 带上来源标签（`queue` / `steer`）时也走这个入口，源标签只写进事件，不改变模型看到的内容。

### present 块

挂了 `ctx.present` 时，每段 assistant 正文先过 `@new-harness/present` 的 `PresentSplitter`，再成为 `loop/delta` 或 `assistant/message` 的一部分：`<present>…</present>` 块从可见正文里剥掉，不会以散文形式进 record。`assistant/message` 落盘后，拆出的每一段交给 `ctx.present.accept(record, payload)`，由服务按实时目录校验并写且只写一条 `present/action` 或 `present/failed`。没有挂 `ctx.present` 时没有拆分器，回复原样记录。它不是工具调用：`single`（chat）没有工具面也能用。

### Steering

`ctx.agentLoop.steer(agent, text)` 只对**正在跑的轮**有效：driver 把一条 `user/message`（source `steer`）追加到当前轮的 record，下一次 step 组装历史时自然看到它；已经构造好、正在流式执行的那一步请求不受影响。它不新开一轮、不结束当前轮，也不改 agent 的 phase。没有进行中的轮（含刚写完 `turn/end`）时返回 `false`，调用方据此报错，避免把消息写进一个不会再被读取的日志位置。排队是另一条路径：`bundle-base` 的 `Harness.queueMessage()` 在轮结束后把消息投进 agent 的 inbox，由正常的一轮消费；steering 不经过 inbox。

### 检查点（checkpoint）

挂了 `ctx.sessionPersistence` 时，loop 在三个屏障先 `flush()` 再继续：

1. **模型请求前**：`request/header` / `request/snapshot` 写完后、`ctx.llm.streamResolved` 被调用前；
2. **每个顶层工具正文前**：`tools.execute()` 在运行一条调用前调用 `onStart`，loop 在那里追加 `tool/call { callId, name }` 并 flush。带 `toolCalls` 的 `assistant/message` 与第一条 `tool/call` 因此一起在同一次 flush 落盘，之后每个工具正文都有自己的 `tool/call` 先落盘（嵌套工具复用外层检查点）；
3. **下一步前**：每个 step 构造下一个请求之前，先把上一步的响应与结果落盘。

flush 失败是失败关闭：本轮以失败收场，**不**发模型请求、**不**执行工具、**不**开始下一步。失败**不写 `checkpoint/failed`**：提交点已经在 `append()` 上，失败当场抛出、堆栈就是现场，为一个不可能落盘的失败留痕没有意义（旧日志里的该事件仍可读）。没有挂持久化服务时检查点是 no-op。

检查点保证的是「已经写进 record 的工作不会丢」，不是「外部副作用恰好一次」。因为 `tool/call` 在正文运行前落盘，恢复能分清两种情况：有 `tool/call` 的中断调用可能已经执行，`repairDanglingToolCalls()` 会追加一条 `TOOL_OUTCOME_UNKNOWN:` 的 `tool/result`（`isError: true`：派生历史不把调用当成功、replay 不重放副作用、也不会自动重试，重试前要核实副作用）；没有 `tool/call` 的调用从未开始，修复结果以 `TOOL_NOT_STARTED:` 开头，可以安全重试。开始新一轮前（以及持久化后端 `open()` 时）loop 会做这次修复；已有结果的调用不动。未完成的 assistant 流是瞬态，不在检查点范围内。

### 流式输出

每一步消费 `ctx.llm.streamResolved`，不再等完整回复，并传入 attempt 报告回调。`text-delta` 会以 `loop/delta(agent, text)` 事件转发给增量 UI，同一批事件再聚合为一条 `assistant/message` 记录。`tool-call` 与 `done` 终止事件同样从流里收集；`error` 或 `aborted` 终止事件让该 step 失败。流里的 `image` 事件经 `ctx.attachments.put()` 存成引用，引用写进该 `assistant/message.blocks`（与文本块并列）；没有挂附件服务时这一步显式失败，而不是把图片丢掉。这些引用就是下一请求交给适配器、由适配器映射成 `[image <id>]` 占位的东西。`done.reasoning` 存在时按到达顺序收集，写进同一份 `assistant/message.blocks`，排在文本与图片块之前；loop 原样透传这些块，让后续请求可以回放。`done` 的 `finishReason` 是 `'length'` 且这一步已经收集到工具调用时，说明工具调用被截断：loop 只写已经产出的 assistant 内容（不带 `toolCalls`），写失败的 `step/end`，不执行任何工具并让这一轮失败。注册表保证流一定以终止事件结束，所以这一步不会等一个永远不来的结尾。record 与持久化格式不变。

### 失败记账

```text
onAttempt(report):                       // 每次真实 provider 调用触发一次
  追加 assistant/attempt { step, attempt, provider, model, outcome, error?, usage?, firstTokenMs?, durationMs? }
  把 report.usage 计入预算
for await (event of llm.streamResolved(...)):
  text-delta -> 追加 text；emit loop/delta
  tool-call  -> 收集
  done       -> finishReason；收集 reasoning
  error      -> 抛 LlmError(failure)
  aborted    -> 抛 LlmError(failure)
```

attempt 只由报告回调写，所以 record 里每次真实 provider 调用恰好一条 `assistant/attempt`，失败终止事件不会再补第二条。同一个计数也让重试与 fallback 可见：第 N 次 attempt 是一次真实调用，它的 `provider`/`model` 就是那次真正落到的地方。`firstTokenMs` 与 `durationMs` 原样拷自注册表报告——用注册表可注入时钟测得的整数——所以全程没有事件的 attempt 只记 `durationMs`；loop 自己从不计时。没有走到 provider 的调用（请求构造失败、排队时被取消）不记 attempt；失败仍以 `step/end` / `turn/end` 与错误文本呈现。`LlmError.failure` 保留稳定码，供调用方分支。

`done` 的 `finishReason` 是 `length` 且这一步收集到工具调用时，这些调用是被截断的工具调用。loop 只写已经产出的 assistant 内容——文本与推理/图片块，绝不写 `toolCalls`——补一条 `step/end { index, toolCalls: 0, outcome: 'failed', error: 'model output truncated (finishReason=length) before tool calls completed' }` 再抛出，因此这一轮以 `failed` 收尾，没有任何工具执行。

### 压缩

loop 不压缩历史，也没有压缩策略。压缩是 `loop/before-step` 的一个监听方：它往 record 追加替换事件（`compaction/prune` / `compaction/checkpoint`），这一步的派生历史随后折叠这些跨度；`replayRequests()` 能重建同一份历史，因为折叠在 record 里。上下文窗口溢出时，同一个服务通过 `loop/context-overflow` 得到一次恢复机会，写完检查点后返回 `true`。依赖只有一个方向：压缩消费 loop 的 `before-step`/溢出事件与 record 的折叠；loop 从不 import 它。

### 工具失败补偿

`ctx.tools.execute()` 拒绝时——取消让整批 abort，或执行器自身抛错——record 里已经有一条请求了这些调用的 assistant 消息。留着不答会让下一次请求非法，所以 loop 为每个被请求的调用补一条 `tool/result`，`content` 为 `"tool execution failed: <detail>"`、`isError: true`，然后再把错误抛出。这一轮仍然失败——错误会走到 `host.fail()`——但日志保持可重放。`tool` 屏障失败是例外：工具没有执行，loop 不写合成结果，直接把 `CheckpointFailure` 抛出去；调用保持悬空，直到下一轮修复把它们记成 `TOOL_OUTCOME_UNKNOWN`（这是准确的，因为它们的 `tool/call` 已经落盘）。

工具自身的失败不走这条路径：`execute()` 已经把它转成普通的 `isError` 结果，写回后这一轮继续。

### 绑定校验

`readBinding()` 只接受 `{ record, route, mode, selection?, controls?, maxParallelToolCalls?, toolFilter?, systemPrompt?, imageBytesBudget?, imageTokenBudget?, budget? }`：record id 非空、route 对象的 `provider` 与 `model` 非空、`mode` 必填且能规范化为合法契约、`selection` 存在时同样必须带非空 provider/model（`reasoningEffort` 给了就必须非空）、`toolFilter` 必须是函数、`systemPrompt` 必须是字符串、并发上限与两套图片预算为正整数、`budget` 的 limits 为正整数且 `used` 为非负数字。校验在每轮的 `try` 里运行，所以下面每条错误都会变成 `agent/error` 并让 agent 回到 `idle`，loop 本身继续取输入。

- `agent loop driver payload must be an object with { record, route }`
- `agent loop binding.record must be a non-empty record id`
- `agent loop binding.route must be an object with { provider, model }`
- `agent loop binding.route must contain non-empty provider and model strings`
- `agent loop binding.mode is required; resolve a mode and pass it to the driver`
- `agent loop binding.selection must be an object with { provider, model }`
- `agent loop binding.selection must contain non-empty provider and model strings`
- `agent loop binding.selection.reasoningEffort must be a non-empty string`
- `agent loop binding.route must contain non-empty provider and model strings`
- `agent loop binding.maxParallelToolCalls must be a positive integer`
- `agent loop binding.toolFilter must be a function`
- `agent loop binding.systemPrompt must be a string`
- `agent loop binding.budget.limits.maxTotalTokens is required`
- `agent loop binding.budget.used.inputTokens/outputTokens must be non-negative numbers`
- `agent loop binding.imageBytesBudget must be a positive integer`
- `agent loop binding.imageTokenBudget must be a positive integer`
- `agent loop record "<id>" is not registered in ctx.records`

因为校验发生在写入用户消息之前，被这样拒绝的一轮不会在 record 里留下任何东西。

### 取消与拆除

`cancel(cause, keepInbox)` 忽略参数，只 abort 进行中的 `AbortController`。中止落在模型调用上时，流以 `aborted` 终止事件结束，attempt 报告记成 `outcome: 'cancelled'`、`error` 为 `ABORTED: …`，抛出后变成 `agent/error`；落在工具批上时，`ctx.tools.execute()` 拒绝，loop 为未应答的调用补 `isError` 结果，错误同样变成 `agent/error`。`dispose()` 关掉 driver 并同样 abort；loop 随后在下一次 `take()` 拒绝时退出。两个方法都不直接动 record。

### record 里有什么

一次带工具的完整轮，在日志里只有这几种形状：

```text
#0  user/message       'read README.md'
#1  assistant/attempt  { step: 1, attempt: 1, provider: 'deepseek', model: 'deepseek-chat', outcome: 'completed', usage: { inputTokens: 12, outputTokens: 4 }, firstTokenMs: 210, durationMs: 640 }
#2  assistant/message  '' with toolCalls [{ callId: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' }]
#3  tool/call          { callId: 'c1', name: 'read_file' }
#4  tool/result        'read:README.md'
#5  assistant/attempt  { step: 2, attempt: 1, provider: 'deepseek', model: 'deepseek-chat', outcome: 'completed', usage: { inputTokens: 21, outputTokens: 6 }, firstTokenMs: 180, durationMs: 520 }
#6  assistant/message  'It documents the package.'
```

这一轮里的每次请求都从这份日志重建，日志也是一轮唯一的持久产物。

工具返回图片时，`tool/result` 在 `content` 旁边带 `blocks`（与 user 消息相同的 `{ type: 'text' }` / `{ type: 'image', attachment }` 块）。loop 只接受 tools 服务给出的、已存在的附件引用；record 保留引用，下一步请求把它交给适配器，由适配器映射成纯文本 `tool` 角色的确定性占位 `[image <id>]`。

assistant 回复带推理时，它按 `assistant/message.blocks` 写入，顺序是推理、文本、图片引用；这些块在下一步请求里原样派生回去，所以能回放带 signature 推理的适配器会从 assistant 历史里拿到它。被截断的工具调用（`finishReason: 'length'` 且已收集调用）只写这些内容块，绝不写 `toolCalls`。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `AgentLoop` 服务与 driver 注册；`LoopDriver` 的绑定校验、轮/step 循环、`loop/before-step` / `loop/context-overflow`、终止事件处理、单次溢出重试、工具执行与错误补偿；`CONTEXT_WINDOW_FAILURE_CODE` / `CONTEXT_WINDOW_FAILURE_TEXT` |
| [`src/request.ts`](src/request.ts) | `buildRequest()`——唯一的请求构造点（历史转换用 `@new-harness/llm` 的消息构造器、context 组装、`prepareCall()`、system 消息、带每请求预算的 user 附件解析）——以及 `toLlmMessage()`、`requestHeader()`、`requestSnapshotHash()`、`requestSnapshotEvent()`、`assertSnapshotFormat()`、`replayRequests()`；`BuildRequestInput`、`BuiltRequest`、`RequestHeader`、`RequestSnapshot`、`RequestSnapshotEvent`、`ReplayedRequest`、`DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET`、`DEFAULT_IMAGE_REQUEST_BYTES_BUDGET` |
| [`src/types.ts`](src/types.ts) | `LoopBinding`：`record`、`mode`、`route`、可选的 `selection`（组装层原地更新的会话级 `ModelSelection`）、`maxParallelToolCalls`、`imageTokenBudget`、`imageBytesBudget` 与调用方持有的 `budget` 状态（`LoopBudgetState`）；请求路径上两个事件的负载 `LoopBeforeStepEvent` / `LoopContextOverflowEvent` |
| [`tests/loop.spec.ts`](tests/loop.spec.ts) | 行为契约：轮与历史、绑定失败、provider 失败与稳定码、取消、拆除、工具轮、长工具循环、注入、schema、每步工具面、请求形状，以及请求快照与它的重建 |
| [`tests/mode.spec.ts`](tests/mode.spec.ts) | 模式契约：`single` 没有工具面、`single` 下请求工具失败关闭、`tool-loop` 缺 `tools` 能力失败、必需能力缺失失败，以及 `sequence` 先计划后执行 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制或设计出处时再读下面这些。

- [`src/index.ts`](src/index.ts)——driver：一个校验函数、一个运行循环、一个轮函数。
- [`src/request.ts`](src/request.ts)——一步的 `ChatRequest`、`request/header` 与 `request/snapshot` 唯一的构造处，以及从 record 重建它们的 `replayRequests()`。
- [`tests/loop.spec.ts`](tests/loop.spec.ts)——行为契约，由脚本化 provider 驱动，不联网。
- [`tests/mode.spec.ts`](tests/mode.spec.ts)——`single`、`tool-loop`、`sequence` 的模式执行契约。
- [`@new-harness/mode`](../mode/README.zh.md)——本包执行的能力组织契约。
- [`@new-harness/llm-token-meter`](../../llm/token-meter/README.zh.md)——写进 `request/header` 的本地输入 token 估算，以及把那些 header 回放成上下文压力序列的一侧。
- [`src/types.ts`](src/types.ts)——绑定的必填与可选字段。
- [`tmp/loop-demo.ts`](../../../tmp/loop-demo.ts)——一次可运行的 ReAct 轮：脚本化 provider、一个工具、不联网。

-----

<a id="model-experience"></a>
## 模型体验

本包发起一轮所需的每一次模型请求；请求的形状就是可观察的约定。

### 模型看到什么

每步一次请求：由 context section 拼出的首条 system 消息（`assembly.system` 为空时省略）、从 record 派生的历史、插在最后一条用户消息之前的注入文本，以及来自 context 组装的工具声明。工具调用以带 `callId` 的 `tool/result` 消息写回，请求它们的 assistant 消息带着 `toolCalls` 原样重放，所以模型下一步看得到自己上一步的计划。之前回复里的 assistant 推理块带着 signature 原样回放给适配器。每一步还把这份请求里重建不出来的那一半写进 `request/snapshot`，所以可以从日志把这次请求重建出来，与真正发出去的那份对照。

### Token 影响

本包不截断、不摘要文本。每个工具 step 至少让历史增长两条事件，且每一步都发送从 record 派生（含替换折叠）的历史，所以 token 开销随 step 数与 record 长度增长。每一步都会把自己的输入估算写进 `request/header`——总量、四类 `estimate` 分项，以及模型能力声明窗口时的 `contextWindow`——这份估算只测量：截断与请求内容都不读它，压缩监听方可以把它当压力输入。图片是请求本身会按预算约束的输入：有尺寸的图片按 provider 口径（`estimateImageTokensFor`）与 `imageTokenBudget` 比较，无尺寸的按字节与 `imageBytesBudget` 比较，哪套超了就去掉最后几张（见[图片与每请求预算](#图片与每请求预算)）。会话 `budget` 不塑形请求：它只累计 provider 报的 `usage`，一旦越过上限就让当前轮失败。

### KV Cache 影响

system 消息每步重新组装，但只要 section 注册表与变量不变就逐字节相同，所以同一轮内请求前缀对缓存友好。历史在步与步之间只追加，注入内容插在最后一条用户消息之前而不是末尾，因此更早的前缀保持稳定。

<a id="known-limitations"></a>
## 已知限制

这些是当前约定本身的约束，不是任务积压。

- **一次一轮，一个 driver。** 每个 agent 串行处理自己的 FIFO；没有跨轮并行、没有子 agent、没有扇出、没有递归。
- **重试、退避与 provider fallback 在 `ctx.llm`，不在本包。** loop 每步只发一次逻辑调用：provider 策略决定重试、退避等待与 fallback 目标，并把每次真实尝试报告回来；loop 把这些报告写成 `assistant/attempt`（真实路由、结局、usage），除上下文窗口溢出的单次重试外自己从不重试。重试与 fallback 用尽后调用失败，这一轮失败；失败码保留在 `assistant/attempt` 与 `LlmError.failure` 里。
- **没有按请求大小做的窗口化。** 每步都发送从 record 派生的历史；loop 自己没有大小预算，也不丢内容。压缩是 `loop/before-step` 的独立监听方，由它把替换事件写进 record（见[压缩](#压缩)）。`LoopBinding.budget` 是会话用量门，不是请求大小预算。loop 会把自己的输入估算写进 `request/header`（`estimatedInputTokens`、`estimate`，模型能力声明窗口时再加 `contextWindow`），但没有一处回读它。
- **预算状态由调用方持有。** loop 改写 `used`、读取 `limits`，但不持久化它们；resume 的正确性依赖组装层按 record 重建 `used`。不报 `usage` 的 provider 对这道门不可见，`used` 只统计 record 里已有的事实（`assistant/attempt.usage`，含失败与取消的尝试）。
- **增量是唯一的流式出口。** 文本增量以 `loop/delta` 发出；工具调用、usage 与终止事件只在 record 和最终的 step 结果里可见。
- **失败文本是 `<CODE>: <message>`，只有一个稳定例外。** `assistant/attempt.error` 是为重放准备的扁平字符串，不是结构化对象；结构化码在抛出的 `LlmError.failure` 里。`CONTEXT_WINDOW` 失败保留稳定码，但 message 换成 `CONTEXT_WINDOW_FAILURE_TEXT`；provider 原文进只落日志的 `assistant/attempt.errorDetail`，不会到达 `agent/error` 或渲染卡片。
- **没有内置的 step/turn 预算。** 一直请求工具的模型会让这一轮持续下去，直到模型自己停止、被用户取消或失败；loop 不提供步数上限，也不替调用方预置 runaway 策略。
- **被截断的工具调用让这一步失败。** provider 在收集到工具调用后以 `finishReason: 'length'` 结束时，这些调用是不完整的：loop 不执行任何工具，只写 assistant 的文本/推理块（不带 `toolCalls`），记一条失败的 `step/end`，并让这一轮失败。这段部分回复不会被自动续写。
- **绑定校验是每轮做的，不是创建时。** 坏绑定在每条输入上都报 `agent/error`，而不是让 `create()` 失败。
- **模式能力检查覆盖 loop 能看到的部分。** 组织方式要求的能力（`model`，`tool-loop` 另有 `tools`）与运行期 `required` 的 service（`model`、`tools`、`attachments`、`approval`、`sandbox`）在这里执行；`memory`、`skills`、`mcp` 没有可查询的运行时 service，只有声明，由组装层核对。`sequence` 按阶段顺序执行，没有阶段级策略、重试或回滚。
- **会话级选择只在绑定带 `selection` 时生效。** 不带它时 `route` 固定；带它时每次请求前重读一次，所以同一轮里跨 step 的切换从下一个 step 生效。`selection` 不校验 provider 是否已注册、模型是否在目录里——那是调用时 `ctx.llm` 报的错误。
- **driver 自己没有状态。** 没写进 record 的东西——包括还没被取走的注入——都找不回来；绑定同一条 record 的新 agent 从日志继续，但旧 agent 的内存上下文随之消失。
- **`request/header.tools` 只记名字。** 它保存这一步的工具名与 schema 顺序，不保存 schema 本身；这一步完整的 schema 在 `request/snapshot.tools` 里（非派生输入变化时才写）。调用参数在请求它们的 assistant 消息里。
- **快照不存消息。** 重建一步请求需要「截至这一步的 record 派生历史」，之后改历史事件会改变重建结果。重建还镜像 `ctx.context.assemble()` 的注入插入位置——某个 hook 或 context 改动改写了消息，重建出的请求就会与发出去的不同。带已删除的嵌套字段 `snapshot.compacted` 的旧日志在 `replayRequests()` 入口直接报错，不会被重放。
- **重放只从调用方提供的字节还原图片。** `replayRequests()` 是纯函数、不做 I/O。给了 `{ images }` 时按快照里的 `imageKept` 重放，能给出这一步真正的 wire 消息；不给时重建请求保留 `ImageAttachmentRef` 块，`verifySession()` 因此不读盘。保留的图片在映射里缺失会报错，而不是静默退回引用。`imageKept` 与 header 预算出现之前的旧日志，回放会内联所有图片并退回缺省预算，它们的省略判定可能与原请求不同。
- **图片预算按请求、按步生效。** `LoopBinding.imageTokenBudget`（缺省 `DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET`，4096 估算 token）约束有尺寸的 user 图片，`LoopBinding.imageBytesBudget`（缺省 `DEFAULT_IMAGE_REQUEST_BYTES_BUDGET`，8 MiB 解码后字节）是无尺寸图片的兜底；超出部分从最后一张开始换成 `[image omitted: <name 或 id>, ~<tokens> tokens, budget <budget> tokens]` 或 `[image omitted: <name 或 id>, <size> bytes, budget <budget>]`。token 估算按 provider 选口径（`openai`/`deepseek` 的 low/high、`anthropic` 的 pixels/750、其余 512 分块兜底），但仍是本地预算启发式，不是 provider 的计费 token 数；`request/header.imageTokens` 记的是同一套启发式。record 只留引用；`request/snapshot.imageKept` 与 header 的生效预算记下判定结果，回放拿到字节后能重建同样的内联/省略划分。被省略的图片仍留在派生历史里；tool/assistant 的图片引用从不内联，也不进预算。
- **文件是标签，不是内容。** user 文件块在发出去的请求里变成 `[file <name|id>]` 文本，loop 从不读它的字节；没有任何东西抽取、摘要或按预算统计文档内容。模型看到的只有这个标签，每一步都会从引用重新推出同一个标签。
- **压缩在本包之外。** loop 不存任何压缩输出；压缩服务往 record 写替换事件，由 record 的折叠应用它们。没有监听方处理溢出时，这一轮以稳定的 `CONTEXT_WINDOW` 文本结束，而不是发一次尽力而为的请求。
- **header 记的是准备值，不是 wire 请求体。** 适配器可能补 provider 缺省值（Anthropic 的 `max_tokens: 4096`）或丢掉不兼容参数（thinking 开启时的 `temperature`）；重放 header 得到的是交给适配器的 `ChatRequest`，不保证逐字节等于 wire。
- **补偿结果是合成的。** 工具批被 abort 时，`tool/result` 的文本是 `tool execution failed: <detail>`；真正的原因只在 `agent/error` 里可见，不在日志里。`tool` 屏障失败是例外：它不写任何合成结果，调用在下一轮开始时被修复成 `TOOL_OUTCOME_UNKNOWN`。
- **没有持久化。** record 活在内存里的 `ctx.records`；loop 除这个服务外不写也不读别处。
- **最后注册的 driver 生效。** 如果别的包在 loop 之后注册了 driver 工厂，`create()` 会用那一个；loop 不检测也不报告这种冲突。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。
- `npx tsx tmp/loop-demo.ts`——打印一次脚本化 ReAct 轮的 record 事件、派生历史与 agent 阶段；不联网。

driver 每次执行一种组织方式，并按模式反应，而不是把拓扑写死。加递归或第二种模型调用形状，仍然意味着写另一个 driver 并注册它，而不是把这个文件撑大；改变能力的组织方式意味着写另一个模式，而不是另一个 driver。压缩是 `loop/before-step` 的监听方加上 record 的替换折叠；选哪种、怎么实现不是这个 driver 的事。上面描述的行为以 `tests/` 下的契约测试为准。

</details>
