---
description: "`ctx.llm` 背后的 `LlmRegistry` 服务：按 route 注册 provider、从每个 provider 端点发现并缓存的模型目录、调用面向适配器现场取精确模型能力、调用参数校验、含文本/推理/图片/文件内容块的最小请求校验、深度冻结的请求、按 provider 执行的失败策略引擎（重试分类、fallback 目标、按 attempt 的限流）、每次 attempt 的报告与首事件/总耗时计时、供插件与 SDK 组装请求的不可变消息构造器、必然以恰好一个终止事件结束且带稳定失败码的透传流、回复聚合，以及六个 `LLM_*` 错误码。"
kind: "package-reference"
---

# @new-harness/llm

[English](README.md) | 中文

## 概述

`@new-harness/llm` 提供 `ctx.llm`：一个 `LlmRegistry` 服务，拥有 provider 注册表，按最小契约校验 `ChatRequest`，把请求深拷贝并冻结，按 `route.provider` 构建 provider，然后要么原样转发该 provider 的 `StreamEvent` 流，要么把它聚合成一条 `ChatReply`。`LlmMessage.content` 是 `LlmContent`：纯文本字符串，或非空的内容块数组——本轮有 `text`、`reasoning`、`image` 与 `file` 块；`reasoning` 块只属于 assistant 历史，可带 provider 签发的 signature；图片既可以是附件引用，也可以是兼容的内联 base64 形状。因此一轮用户输入可以把图片交给模型，而纯文本请求的字节一点也不变；引用由 loop 在发出前解析，注册表与适配器看到的仍是内联字节。注册表只校验块的形状，wire 映射由各适配器负责。它转发的每条流都以恰好一个终止事件结束——成功是 `done`，失败是 `error`，取消是 `aborted`；适配器用 `LlmProviderError` 分类失败，因此调用方按稳定码分支，不解析错误文本。按 provider 生效的策略把一次逻辑调用展开成一串有界的 attempt：对可重试失败在同一目标内重试、切换到其它已注册的 fallback 目标、按 per-provider 的并发与每分钟配额给 attempt 排队，并把每次真实 attempt 报给可选的 `onAttempt` 回调。本包不持有任何模型连接，也不发 HTTP：provider 由外部注册，连接细节留在它们自己的闭包里。provider 也可以从一份描述挂载——身份、环境变量名，以及可选的 `resolveModel`/`probeModels` 钩子——再叠加可选配置。模型目录只有一个来源：`refreshModels(provider)` 调描述的 `probeModels` 并缓存结果，因此 `listProviders()`、`listModels()` 与 `resolveModel()` 读的是一份从空开始、由 `configure()` 清空的发现缓存。调用面是另一条路：`prepareCall()` await 适配器的 `resolveModel` 钩子，拿该精确模型的能力来校验或物化调用参数（`reasoningEffort`、`maxTokens`、`temperature`、`stop`），但不猜默认值；适配器没有钩子或钩子返回 undefined 时按「模型未列出」处理，不做模型级校验。发现只填目录，永远不喂调用面。loop、工具执行器或 UI 需要一种不绑定提供方的模型调用方式时，挂载它。挂载服务不会启动任何东西；在注册 provider 之前，`stream()` 抛 `LLM_NO_PROVIDER`，`call()` 以它拒绝。插件与 SDK 用四个导出的消息构造器——`systemMessage`、`userMessage`、`assistantMessage`、`toolResultMessage`——组装请求：它们校验消息的最小形状，返回深拷贝并冻结的 `LlmMessage`；每条真实 attempt 的报告还带由可注入时钟测得的 `firstTokenMs` 与 `durationMs`。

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

### 挂载服务并注册 provider

`LlmRegistry` 继承 Cordis 的 `Service`，把自己注册为 `ctx.llm`，同时也是本包的默认导出。provider 就是带一个 `stream(request, signal?)` 方法、返回 `StreamEvent` 异步迭代器的对象；工厂每次调用构建一个。

```text
import { Context } from 'cordis'
import LlmRegistry from './src/index.ts'
import type { LlmProvider } from './src/index.ts'

const ctx = new Context()
await ctx.use(LlmRegistry) // provides ctx.llm

const off = ctx.llm.register('stub', (route): LlmProvider => ({
  async *stream(request, signal) {
    yield { type: 'text-delta', text: 'hi' }
    yield { type: 'done', finishReason: 'stop' }
  },
}))
```

### 从描述挂载 provider

provider 还有稳定身份、并且能被问「你提供哪些模型」时，用 `mountProvider(descriptor, build, config?)` 挂载。描述会同步校验，非法时抛 `LLM_INVALID_REQUEST` 并点名字段。构建器每次 attempt 调一次，收到冻结的 route 与当前生效的配置。

```text
import type { LlmProviderBuilder } from './src/index.ts'

const build: LlmProviderBuilder = ({ route, config }) => ({
  async *stream(request, signal) {
    yield { type: 'text-delta', text: `via ${config.baseURL ?? 'default'}` }
    yield { type: 'done', finishReason: 'stop' }
  },
})

const off = ctx.llm.mountProvider(
  {
    id: 'stub',
    label: 'Stub',
    settingsKey: 'stub',
    defaultBaseURL: 'https://api.stub.test',
    baseURLEnv: ['STUB_BASE_URL'],
    apiKeyEnv: ['STUB_API_KEY'],
    probeModels: async () => [
      {
        id: 'stub-1',
        label: 'Stub One',
        contextWindow: 8192,
        maxOutputTokens: 256,
        reasoningEfforts: [{ id: 'low' }, { id: 'high', label: 'High' }],
        inputModalities: ['text'],
        systemPromptUpdate: 'in-history',
      },
    ],
  },
  build,
  { baseURL: 'https://proxy.stub.test/v1' },
)
```

描述里没有模型清单。挂载本身不填目录；`refreshModels('stub')` 用该 provider 当前生效的配置调用 `probeModels`，把它返回的东西缓存下来。目录只列结构：每个数字、力度与模态都是端点放进去的。注册表从不猜 `contextWindow`、`maxOutputTokens` 或默认力度；没刷新过的 provider 就是空目录。

这份缓存是展示面：它喂给 `listProviders()`、`listModels()` 与 `resolveModel()`，而这三个方法也只读它。调用面是描述里可选的 `resolveModel` 钩子——一个异步的 `(input) => LlmModelInfo | undefined`，由适配器按自己信任的来源回答某个精确模型的能力。`prepareCall()` await 它来校验 `reasoningEfforts` 并限制 `maxTokens`。没有钩子、或钩子返回 undefined 时，不管发现缓存里有什么，该模型在调用面都按「未列出」处理；provider 配置默认值仍然生效。钩子抛错、返回非法结构、或返回的 id 与请求的模型不一致时抛 `LLM_PROVIDER_FAILED`，不会悄悄降级成「未列出」。

### 查看与配置 provider

`listProviders()` 按首次注册顺序为每个 provider 返回一份视图，含描述字段、发现缓存与配置状态。`listModels(provider?)` 返回某个 provider 的缓存目录；不给 provider 时把全部缓存串起来，同 id 只保留首次出现。`resolveModel(route)` 按 id 查一个模型，provider 或 id 未知时返回 `undefined`——目录是元数据，不是白名单，而且这个方法只读缓存：`prepareCall()` 不读它。任何视图都不含密钥——`config.apiKey` 与环境变量的值都不出现，只有能存放密钥的环境变量名。

```text
ctx.llm.configure('stub', {
  baseURL: 'https://proxy.stub.test/v2',
  apiKeyEnv: 'STUB_PROXY_KEY',        // 环境变量名
})
// 也可以直接把密钥交给注册表；两者互斥
ctx.llm.configure('stub', { apiKey: 'sk-from-config-store' })
await ctx.llm.refreshModels('stub')          // 给新端点重新填缓存
const providers = ctx.llm.listProviders()    // [{ id, label, ..., models, configured, error?, catalogError?, policy? }]
const models = ctx.llm.listModels('stub')    // 缓存里的发现结果，刷新前为空
const model = ctx.llm.resolveModel({ provider: 'stub', model: 'stub-1' })
```

配置校验不抛错：`baseURL` 必须是非空的 `http://` 或 `https://` 地址，`apiKeyEnv` 必须是非空字符串，`apiKey` 是非空字符串且不得与 `apiKeyEnv` 同时出现（凭据只有一个来源）；可选的 provider 默认值 `reasoningEffort`（非空字符串）、`maxTokens`（正整数）、`temperature`（`[0,2]` 内有限数）与调用控制参数同口径校验。可选的 `policy` 也只做结构校验：`retry.attempts` 是正整数，两个退避毫秒数是非负整数，每个 fallback 目标是非空 provider（模型可选且非空），两个 `limits` 上限都是正整数。校验失败时，该 provider 的视图变成 `configured: false`，`error` 点名字段；上一份合法配置保持不动，其它 provider 照常可用，调用该 provider 抛 `LLM_PROVIDER_CONFIG`。配置未注册的 provider 抛 `LLM_NO_PROVIDER`。合法配置替换上一份配置并清掉 error。无论成败，这次调用都先清空该 provider 的发现缓存——`models` 变成空数组、`catalogError` 消失——因为端点可能已经换了。`configError(config)` 也从包里导出，给必须在落盘前校验配置的宿主用：返回第一个问题或 `undefined`。

### 重试、fallback 与限流

provider 配置里可以带 `policy`，它是注册表对每一次路由到该 provider 的调用都要执行的失败策略：

```text
ctx.llm.configure('deepseek', {
  policy: {
    retry: { attempts: 3, baseDelayMs: 250, maxDelayMs: 4000 },
    fallback: [{ provider: 'openai', model: 'gpt-4o' }],
    limits: { concurrency: 4, requestsPerMinute: 60 },
  },
})
```

`retry.attempts` 是该目标最多发起的调用次数（含首次），两个延迟值可选。`fallback` 按顺序列出主 provider 重试耗尽或失败不可重试后依次尝试的目标；没给 `model` 的目标沿用请求里的模型。链永远从请求命中的 provider 开始，并且只读它的 fallback 列表。`limits` 限制同时进行的 attempt 数（`concurrency`）与 60 秒滑动窗口内允许开始的 attempt 数（`requestsPerMinute`）；超限的 attempt 排队而不是失败，排队中的 attempt 可被调用方信号取消。

哪些失败会重试：

| 失败码 | 同一目标内重试？ | 该目标放弃后 |
|---|---|---|
| `RATE_LIMIT` | 是 | 下一个 fallback 目标；没有目标则整次调用失败 |
| `PROVIDER_ERROR` | 是 | 下一个 fallback 目标；没有目标则整次调用失败 |
| `AUTH`、`MISSING_CREDENTIAL`、`INVALID_REQUEST`、`CONTEXT_WINDOW` | 否 | 立即切下一个 fallback 目标 |
| `ABORTED` | 否 | 整次调用以取消收尾；不切 fallback |

一次可重试失败后的退避是 `baseDelayMs * 2^(n-1)`（`baseDelayMs` 默认 250），受 `maxDelayMs` 上限约束。`RATE_LIMIT` 失败且 `LlmProviderError` 带 `retryAfterMs` 时等待 `max(退避, retryAfterMs)`；上限不会缩短端点要求的时限。每次等待都可被调用方信号取消。

配额按 provider 记账、跨调用共享，并且按 attempt 取用，而不是按一次逻辑调用：重试与 fallback 目标各自从自己的 provider 取配额。未注册的链位不取配额、也不产生报告，它算一次失败并让链继续往后走。

### 观察 attempt

`stream()`、`streamResolved()` 与 `call()` 都接受 `{ signal?, onAttempt? }`。`onAttempt` 每次真实 provider 调用收到一条 `LlmAttemptReport`（成功也报），`attempt` 从 1 开始，跨重试与 fallback 目标连续编号。它可以返回 `Promise`，注册表在流继续之前 `await` 它；**它抛错不会被吞掉**——观察者替调用方把失败咽下去会让「这次调用失败了」少一个真实原因，所以调用随之失败：

```text
await ctx.llm.call(request, {
  onAttempt: (report) => {
    // { attempt: 1, provider: 'deepseek', model: 'deepseek-chat', outcome: 'failed',
    //   error: { code: 'RATE_LIMIT', message: 'slow down' },
    //   firstTokenMs: 180, durationMs: 240 }
    // { attempt: 2, provider: 'openai', model: 'gpt-4o', outcome: 'completed',
    //   usage: { inputTokens: 120, outputTokens: 40 },
    //   firstTokenMs: 320, durationMs: 910 }
  },
})
```

`outcome` 是 `completed`、`failed` 或 `cancelled`；失败与取消的报告带 `error: { code, message }`，成功的报告在 provider 给了 `usage` 时带上它。`firstTokenMs` 是从 attempt 开始到第一个非终止事件的毫秒整数，`durationMs` 是从开始到终止事件的毫秒整数；两者都用注册表可注入的 `now()` 测量，假时钟测试因此拿到确定值。全程没有产出任何事件的 attempt 只报 `durationMs`，报告里不存在 `firstTokenMs` 这个键。这个回调是可观测性：它抛出的异常被吞掉，不改变调用结果。没有真正到达 provider 的 attempt 不产生报告——排队中被取消的 attempt、没有注册记录的链位，以及构建 provider 就抛错的链位。

### 组装调用参数

`prepareCall(route, controls?)` 是异步的：先校验控制参数，再 await 适配器的 `resolveModel` 钩子取该精确模型的能力，最后 resolve 出冻结的 `{ route, model?, reasoningEffort?, maxTokens?, temperature?, stop? }`，可直接摊进请求。它不改写请求，也不调用 provider。模型查询走调用面——这里不读发现缓存；`resolveModel()` 仍然是 `/api/models` 与 UI 列目录用的缓存查询。

```text
const prepared = await ctx.llm.prepareCall(
  { provider: 'stub', model: 'stub-1' },
  { reasoningEffort: 'high', temperature: 0.2, stop: ['END'] },
)
// { route: { provider: 'stub', model: 'stub-1' }, model: {...}, reasoningEffort: 'high', temperature: 0.2, stop: ['END'] }

const request = {
  ...chatRequest,
  route: prepared.route,
  ...(prepared.reasoningEffort === undefined ? {} : { reasoningEffort: prepared.reasoningEffort }),
  ...(prepared.maxTokens === undefined ? {} : { maxTokens: prepared.maxTokens }),
  ...(prepared.temperature === undefined ? {} : { temperature: prepared.temperature }),
  ...(prepared.stop === undefined ? {} : { stop: prepared.stop }),
}
```

取值分层：显式 `controls` 最先；`maxTokens` 然后落到适配器返回能力的 `maxOutputTokens`，两者都没有时才用 provider 配置的 `maxTokens`（适配器声明了上限时 provider 默认不参与）；`reasoningEffort` 与 `temperature` 落到 provider 配置。`stop` 完全没有回落层：provider 配置不能声明停止序列，模型能力也不带它，返回值是显式 controls 数组的冻结副本。先校验控制参数本身：给出 `reasoningEffort` 时必须非空，给出 `maxTokens` 时必须是正整数，给出 `temperature` 时必须在 `[0,2]` 内，给出 `stop` 时必须是非空数组且每个元素非空，否则抛 `LLM_INVALID_CALL_CONFIG`。适配器没有 `resolveModel` 钩子或返回 undefined 时，返回合并后的控制参数，不做模型级校验：没列出的 id 仍然可以调用，provider 配置默认值仍然生效。钩子返回能力时，声明了 `reasoningEfforts` 就必须命中其中一个 id（没命中时错误里列出可用 id），声明了 `maxOutputTokens` 就把它作为 `maxTokens` 的硬上限（显式值超过就拒绝），没声明的值保持 `undefined`，不猜。可选的第三个参数是 `AbortSignal`：它会被转给适配器的 `resolveModel` 钩子，网络查询可以被取消；已取消的信号在钩子执行前就拒绝，查询中被取消以 `AbortError` 抛出（loop 把这一轮记为 cancelled，而不是 failed）。

### 调用一次并拿到回复

```text
const reply = await ctx.llm.call({
  route: { provider: 'stub', model: 'stub-1' },
  messages: [{ role: 'user', content: 'hello' }],
  maxTokens: 64,
  temperature: 0.2,
})
// { text: 'hi', toolCalls: [], finishReason: 'stop' }
```

### 在消息里带图片或文件

`LlmMessage.content` 是纯文本字符串，或非空的内容块数组。有四种块：`{ type: 'text', text }`、`reasoning` 块、`image` 块与 `file` 块。`reasoning` 块是 `{ type: 'reasoning', text, signature? }`：只出现在 `assistant` 消息上，保存模型在回复前给出的推理正文——Anthropic 的 thinking 或 OpenAI 兼容的 `reasoning_content`。`signature` 是 provider 签发的回放凭据；没有它的块不能回传给要求签名的协议。适配器把推理作为完整块挂在 `done` 事件上（`done.reasoning`），不是增量事件。`image` 块有两种形状——`{ type: 'image', attachment }`，其中 `attachment` 是 `@new-harness/attachment` 的 `ImageAttachmentRef`；以及兼容的内联形状 `{ type: 'image', mediaType, data }`，`data` 是不带 `data:` 前缀的标准 base64。带引用的块是消息/请求的中间形状：`@new-harness/loop` 通过 `ctx.attachments.read()` 解析它，只把内联形状交给适配器。`file` 块是 `{ type: 'file', attachment }`，携带 `FileAttachmentRef`；它从不带字节——`buildRequest()` 与适配器都把它映射成确定性文本 `[file <name|id>]`。字符串仍然是字符串，纯文本请求的 wire 字节不变。

```text
import type { LlmContent } from './src/index.ts'

const content: LlmContent = [
  { type: 'text', text: '这张图里是什么？' },
  { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
  { type: 'file', attachment: notesRef }, // 来自 ctx.attachments.putFile()
]

await ctx.llm.call({ route, messages: [{ role: 'user', content }] })
```

注册表只校验块的形状：数组必须非空，`text` 块要有字符串 `text`，`reasoning` 块只在 `assistant` 上被接受、`text` 必须非空且给出 `signature` 时必须非空，`image` 块要么带非空附件引用，要么带非空 `mediaType` 与非空 base64 `data`，`file` 块要有完整文件引用（id、mediaType、size、sha256、name），未知 `type` 报 `LLM_INVALID_REQUEST`。哪种角色能带图片、块怎么落到 wire 上由适配器决定：OpenAI 兼容适配器把 user 的内联图片块映射成 `image_url` data URL，Anthropic 映射成 base64 `image` source。`tool` 与 `assistant` 消息的 wire 形状只有文本：它们上面的图片块被映射成 `imagePlaceholderText()` 给出的确定性占位——引用是 `[image <附件 id>]`，兼容内联块是 `[image <mediaType>]`——base64 不会到达承载不了它的角色，图片也不会被悄悄丢掉。user 的文件块直接到达适配器时映射成 `filePlaceholderText()` 的 `[file <name>]`（没有展示名时退 `[file <id>]`），不报错。user 消息上未解析的图片引用块到达适配器仍报 `INVALID_REQUEST`；`inlineImageData()` 是适配器共用的守卫。

### 构造不可变消息

插件与 SDK 组装 `ChatRequest` 时用四个导出的构造器代替对象字面量。每个构造器都校验消息的最小形状，深拷贝正文块与工具调用，并冻结返回值，因此调用方之后修改自己的数组不会改变已经构造好的请求：

```text
import { assistantMessage, systemMessage, toolResultMessage, userMessage } from './src/index.ts'

const messages = [
  systemMessage('你是一个简洁的助手。'),
  userMessage('读一下 package.json'),
  assistantMessage('', { toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"package.json"}' }] }),
  toolResultMessage('c1', '{ "name": "pkg" }', { name: 'read' }),
]
// 每条消息、它的正文数组、每个内容块以及每次工具调用都被冻结
```

`systemMessage` 与 `userMessage` 只收正文；`assistantMessage` 接受 `{ toolCalls? }`，其它角色不能携带工具调用；`toolResultMessage(callId, content, { name? })` 要求非空 `callId`，并拒绝空的内容块数组。正文是字符串或非空块数组，用请求校验同一套块规则检查。可选字段整个省略而不是写成 `undefined`，因此构造器产出的普通对象形状与对象字面量完全一致。构造器不做请求级校验：provider/model/messages 的组合仍在 `stream()` 或 `call()` 收到请求时校验。

### 流式转发事件

```text
const controller = new AbortController()
for await (const event of ctx.llm.stream(request, { signal: controller.signal })) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  else if (event.type === 'tool-call') console.log(event.callId, event.name, event.arguments)
  else if (event.type === 'image') save(event.mediaType, event.data) // 回复里的 base64 图片
  else if (event.type === 'done') {
    console.log(event.finishReason, event.usage)
    if (event.reasoning !== undefined) saveReasoning(event.reasoning) // 完整推理块
  }
  else console.log(event.type, event.code, event.message) // error | aborted
}
```

除文本与工具调用外，provider 流还可能带 `{ type: 'image', mediaType, data }` 事件：provider 在回复里带回的图片，`data` 是不带 `data:` 前缀的标准 base64。OpenAI 兼容适配器对 URL 是 base64 data URL 的 `image_url` content part 发这个事件（远端 URL 报 `PROVIDER_ERROR`），Anthropic 适配器对带 base64 source 的回复 `image` 块发这个事件。注册表原样转发；`@new-harness/loop` 通过 `ctx.attachments` 存成引用并写进 `assistant/message.blocks`。`call()` 只聚合文本与工具调用，所以需要回复图片的调用方必须消费 `stream()`。

`done` 事件还可能带 `reasoning`：provider 产出的完整推理块，按到达顺序，每块是 `{ type: 'reasoning', text, signature? }`。Anthropic 适配器挂上从 `thinking_delta` / `signature_delta` 累积出的块并带上 signature；OpenAI 兼容适配器把流里累积的 `reasoning_content` 拼成一块，没有 signature。推理不是单独的事件：它随终止事件返回，所以在 `done` 之前失败的流不带推理。`call()` 忽略 `done.reasoning`；需要推理的调用方读流并自己持久化这些块。

`stream()` 按 provider 吐出事件的节奏原样转发，顺序不变、对象不变，并且必然以恰好一个终止事件结束：

- `done`——provider 正常结束，带 `finishReason` 与可选 `usage`。
- `error`——provider 失败，带稳定 `code`（见下面的失败码表）、说明与可选 `usage`。
- `aborted`——调用被取消：调用方的信号已中止，或 provider 抛了 `AbortError`；码固定是 `'ABORTED'`。

provider 没有给出结尾时由注册表补：正常结束却没有终止事件的 provider 得到合成的 `{ type: 'error', code: 'PROVIDER_ERROR', message: 'provider stream ended without a terminal event' }`；抛 `LlmProviderError` 的 provider 得到带该码的 `error`；抛其它错误得到 `PROVIDER_ERROR`；信号已中止时抛错得到 `aborted`。终止事件原样透传并立即停止转发：provider 之后吐出的事件一律丢弃，生成器随之关闭。`call()` 是同一条流聚合出来的——遇到 `done` 返回，遇到 `error`/`aborted` 抛 `LLM_PROVIDER_FAILED`，并带 `failure: { code, message }`。`image` 事件被 `call()` 丢掉：`ChatReply` 没有图片字段，需要回复图片的调用方读流并自己持久化。

带策略时，没有向调用方产出过任何事件的失败 attempt 会被重试或换成下一个 fallback 目标：它的 `error` 不转发，只有最终 attempt 的终止事件到达调用方。一旦某个 attempt 已经产出事件，它的失败就原样转发，既不重试也不切 fallback——切换会把两条流拼起来或重复输出。`aborted` 结局永远立即结束调用，不重试、不 fallback。

取消信号原样转交给 provider，注册表自己不中止任何东西。

### 刷新模型目录

描述可以带 `probeModels(input)`，由 provider 包针对自己的端点实现。`refreshModels(provider, { signal? })` 用该 provider 当前生效的配置调用它，并把结果写进缓存：

```text
const live = await ctx.llm.refreshModels('deepseek')
// 例如 [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }]——端点报什么就是什么
const cached = ctx.llm.listModels('deepseek') // 同一份列表，现在到处都看得到
```

- 未注册的 provider 抛 `LLM_NO_PROVIDER`。
- 描述里没有 `probeModels` 的 provider 抛 `LLM_DISCOVERY_UNSUPPORTED`。
- 配置已被判为失败的 provider 在探测前抛 `LLM_PROVIDER_CONFIG`。
- 探测本身抛错时变成 `LLM_PROVIDER_FAILED`，探测的失败码放在 `failure` 里；上一次的列表保留，原因记进 `catalogError`。
- 探测结果过不了目录结构规则时同样变成 `LLM_PROVIDER_FAILED`：保留上一次的列表、记下原因，不做部分采纳。
- 传入的 `signal` 已经中止时，在探测前就以 `AbortError` 拒绝；探测过程中被取消也一样，且不改动缓存。

成功刷新会替换缓存列表并清掉 `catalogError`。从未刷新过的 provider 目录为空，这不是错误：没有任何 provider 是带着模型清单挂载的。注册表自己不会调 `refreshModels()`，也不把发现结果并进别处——结果就是目录。

发现与能力查询是两个入口，不是一条流水线：缓存服务展示与查找，`prepareCall()` 校验的是适配器 `resolveModel` 钩子的返回值。想让发现的模型事实进入调用面，适配器必须从那个钩子里返回它们；三个内置适配器都不声明钩子，所以它们的调用面原样透传 controls，只有 provider 配置默认值生效。

### 注册表校验什么

请求校验在调用时同步发生，并且总是先于 provider 查找。它只拦调用方的笔误：

- `route.provider` 与 `route.model` 去掉首尾空白后必须非空。
- `messages` 必须是非空数组。
- 每条消息的 `content` 必须是字符串或非空内容块数组：`text` 块要有字符串 `text`，`reasoning` 块只在 `assistant` 上被接受、`text` 必须非空且给出 `signature` 时必须非空，`image` 块要么带非空附件引用，要么带非空 `mediaType` 与非空 base64 `data`，未知块 `type` 直接拒绝。
- `role: 'tool'` 消息必须带非空的 `toolCallId`。
- `toolCalls` 只能出现在 `assistant` 消息上，必须是数组，每项要有非空 `callId`、非空 `name` 与字符串 `arguments`。
- 给出 `maxTokens` 时，它必须是正整数。
- 给出 `temperature` 时，它必须是 `[0, 2]` 内的有限数。
- 给出 `reasoningEffort` 时，它必须是非空字符串；原样转交 provider，不解释。
- 给出 `stop` 时，它必须是非空数组，且每个元素都是非空字符串；原样转交 provider，不解释。

别的都不查。模型名、上下文长度、工具声明，以及 `arguments` 里的 JSON，都是 provider 的事，原样透传。

### 注册规则

- provider 要么由工厂注册（`register`），要么由描述加构建器挂载（`mountProvider`）；同一个 id 最后注册的生效。`has(route)` 只看 `route.provider`，从不看 `route.model`，并且在该 provider 配置失败期间返回 false。
- 返回的 disposer 只摘掉它装的那次注册。注销一个已被覆盖的注册什么也不改变，重复调用是空操作。
- 注册走 `ctx.effect()`，所以在子 fiber 上做的注册会随该 fiber 拆除而消失。
- 工厂每次 attempt 调一次，收到该次 attempt 的冻结 `ModelRoute`，可以把连接状态关在闭包里。同一 provider 下换模型不需要重新注册。
- `mountProvider()` 给了描述但没给 `config` 时算已配置，配置为空。`config` 非法时不抛错：provider 挂上了，但被标为不可用，和 `configure()` 失败后一样。
- `register()` 注册的 provider 配置为空；之后可以用 `configure()` 补默认值与 `policy`，和挂载出来的 provider 完全一样。

### 回复与失败

`call()` 把每个 `text-delta` 按到达顺序拼进 `text`，按到达顺序收集 `tool-call`，并从 `done` 终止事件取 `finishReason` 与可选的 `usage`。`image` 事件被 `call()` 丢掉：`ChatReply` 没有图片字段，需要回复图片的调用方读流并自己持久化字节。`done.reasoning` 同样被丢掉：`ChatReply` 没有推理字段，需要推理的调用方读流并持久化这些块。`error` 终止事件以 `LLM_PROVIDER_FAILED` 拒绝，并带 `failure: { code, message }`；`aborted` 终止事件同样拒绝，`failure.code === 'ABORTED'`。终止事件之前已经吐出的事件已经交付，不会重放。已注册但配置失败的 provider 在请求校验之后、构建 provider 之前就以 `LLM_PROVIDER_CONFIG` 拒绝。整条链都失败时，拒绝消息列出尝试过的 route 链与最后失败码——`llm call failed (tried deepseek/deepseek-chat → openai/gpt-4o): PROVIDER_ERROR: ...`——`failure` 仍是最后一次失败的 `{ code, message }`。

`error` 终止事件可以携带的失败码：

| `LlmFailureCode` | 含义 |
|---|---|
| `MISSING_CREDENTIAL` | 适配器找不到 API key |
| `AUTH` | 端点拒绝凭证（401/403） |
| `RATE_LIMIT` | 端点限流（429） |
| `CONTEXT_WINDOW` | 请求超出模型上下文窗口 |
| `INVALID_REQUEST` | 端点拒绝了请求形状 |
| `PROVIDER_ERROR` | 端点、网络、协议或 SSE 失败 |
| `ABORTED` | 取消；只出现在 `aborted` 事件上 |

适配器通过抛 `LlmProviderError(code, message)` 报告这些失败；provider 抛裸 `Error` 时归为 `PROVIDER_ERROR`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

本包是注册表加一个调度器，不是客户端。`LlmRegistry` 持有一张 `ProviderId` 到注册记录的表，以及围绕它的操作：注册、查找、描述发现缓存、组装调用参数、按策略执行调用。provider 契约只有一个方法，所以适配器可以二十行，也可以包一层厂商 SDK，本包永远不需要知道是哪一种。两个决定让接缝保持窄：请求离开注册表之前先被拷贝并冻结；每个失败都被归一成六个错误码之一，调用方不必按提供方分支。结尾由转发层负责：到达调用方的流一定以恰好一个终止事件结束，无论它是 provider 自己给的、由失败补的，还是由取消补的。结尾之下的 attempt 由策略引擎负责：调用方没看见的失败 attempt 可以重试或换成 fallback 目标，只有最终 attempt 的终止事件被转发。模型事实也照这条切开：发现缓存服务展示，调用面由适配器现场回答能力问题。

### 请求路径

```text
stream(request, { signal, onAttempt }):
  assertValidRequest(request)                    -> throw LLM_INVALID_REQUEST
  frozen = freezeData(copyData(request))
  primary = registrations[route.provider]        -> throw LLM_NO_PROVIDER
                                                 -> configError 存在时 throw LLM_PROVIDER_CONFIG
  return run(frozen, { signal, onAttempt })      -> 策略引擎；必然以恰好一个终止事件结束

run(request):
  chain = [ { provider: route.provider, model: route.model },
            ...primary.policy.fallback.map(t => ({ provider: t.provider,
                                                   model: t.model ?? route.model })) ]
  attempt = 0; last = undefined
  for target of chain:
    registration = registrations[target.provider]   // 未注册 / 配置失败 -> 该链位失败，继续
    tries = registration.policy.retry.attempts ?? 1
    for index in 1..tries:
      if aborted: yield aborted; return
      release = await gate.acquire(signal)          // 按 attempt 取配额；超限时排队
      try:
        provider = build(route)                    // 构建失败 -> outcome failed，不产报告
        attempt += 1
        outcome = yield* invoke(provider, request, route, signal)
        onAttempt(report(attempt, target, outcome)) // 回调异常被吞掉
      finally: release()
      completed -> yield done; return
      cancelled -> yield aborted; return
      failed:
        last = outcome.failure
        if outcome.visible: yield error; return     // 已产出事件，不重试、不切换
        if !RETRYABLE(code) || index >= tries: break    // 下一个链位
        await backoff(...)                          // 被取消 -> yield aborted; return
  yield error(last)                                 // 全部链位失败
```

校验先跑，所以即使没有注册 provider，格式错误的请求也报 `LLM_INVALID_REQUEST`。`stream()` 在自己的函数体里完成校验与主 provider 查找，因此这些失败都是同步抛出，而不是等到第一次迭代；一旦开始迭代，失败以 `error`/`aborted` 事件到达，不再以异常到达。链只由主 provider 的策略构建：fallback 目标自己的 `fallback` 列表不会被遍历。

### 目录与配置

```text
mountProvider(descriptor, build, config?):
  descriptorError(descriptor)                    -> throw LLM_INVALID_REQUEST
  record = normalize(descriptor) + EMPTY_CONFIG  -> 已配置，catalog = EMPTY

configure(provider, config):
  lookup                                          -> throw LLM_NO_PROVIDER
  catalog = EMPTY                                 // 端点可能变了
  configError(config)                            -> 记 configError；保留上一份配置
  else 替换配置、清 error，把 policy.limits 应用到该 provider 的配额

refreshModels(provider, { signal? }):
  lookup                                          -> throw LLM_NO_PROVIDER
  descriptor.probeModels                          -> throw LLM_DISCOVERY_UNSUPPORTED
  configError 已存在                              -> throw LLM_PROVIDER_CONFIG
  probe({ route: { provider }, config })          -> 保留 models、记 catalogError、throw LLM_PROVIDER_FAILED
  modelCatalogError(result, 'discovered models')  -> 保留 models、记 catalogError、throw LLM_PROVIDER_FAILED
  else catalog = { models: 冻结并规范化的结果 }    // 清掉 catalogError

describe(registration):
  { id, label?, settingsKey?, defaultBaseURL?, baseURLEnv?, apiKeyEnv?, models, configured, error?, catalogError?, policy? }
```

`models` 是发现缓存，也是展示面：每个注册记录只保存最近一次成功的发现结果（第一次成功之前是空数组），只有 `refreshModels()` 写它。`listProviders()` 按 map 顺序读注册记录，也就是首次注册顺序；重新注册同一个 id 会原地替换记录，不改变位置。不带参数的 `listModels()` 把每个注册记录的缓存目录串起来，每个 id 只保留首次出现。这些函数都不复制密钥，因为本包从不存密钥，只存环境变量名。调用面不读这份缓存；它问适配器的 `resolveModel` 钩子，并把当前配置传过去。

### 拷贝与冻结

`copyData()` 递归重建数组与普通对象值；遇到 `Date`、`Map`、`Set`、`Buffer` 或类实例时，直接以 `LLM_INVALID_REQUEST` 拒绝并指出到达它的路径，而不是把它压成 `{}`。`freezeData()` 随后自上而下冻结它到达的每个对象。于是 provider 收到一个改不动的结构，与调用方的对象不共享任何东西：给 `request.messages[0].content` 赋值会抛错，而调用方的数组无论如何都不受影响。代价是每次调用多一份请求拷贝，这是故意的——provider 不能改写调用方以为自己发出去的东西。

`src/message.ts` 的消息构造器复用的正是这两个函数：先校验以角色固定的最小形状，再拷贝正文（字符串或块数组）与工具调用，最后冻结返回的消息。继续用对象字面量拼消息的调用方不受影响——构造器产出的普通形状与它一致，可选字段同样整个省略。

### 调用参数组装

```text
prepareCall(route, controls?): Promise
  assertValidControls(controls)                  -> throw LLM_INVALID_CALL_CONFIG
  model = await descriptor.resolveModel({ model: route.model, config })
                                                 // 无钩子或返回 undefined -> 按未列出处理
  defaults = 已注册 provider 的配置
  reasoningEffort = controls.reasoningEffort ?? defaults.reasoningEffort
  temperature     = controls.temperature     ?? defaults.temperature
  maxTokens       = controls.maxTokens       ?? defaults.maxTokens
  stop            = controls.stop 的冻结副本   // 没有 provider / 模型默认层
  if model === undefined: return 冻结的 { route, reasoningEffort?, maxTokens?, temperature?, stop? }  (不做模型级校验)
  if model.reasoningEfforts 声明了 id 且 reasoningEffort 有值:
    必须命中其一                                   -> throw LLM_INVALID_CALL_CONFIG
  if model.maxOutputTokens:
    maxTokens = maxTokens ?? model.maxOutputTokens
    maxTokens 超过 model.maxOutputTokens           -> throw LLM_INVALID_CALL_CONFIG
  return Object.freeze({ route, model, reasoningEffort?, maxTokens?, temperature?, stop? })
```

`prepareCall()` 是纯读取：它构造一个新的冻结对象，从不写调用方的 `route` 或 `controls`。能力来源是适配器的 `resolveModel` 钩子，而不是注册表的发现缓存；钩子收到模型 id 与当前生效配置。注册表用同一套目录规则校验返回结构，要求返回的 `id` 等于 `route.model`，再把结果规范化并冻结。钩子抛 `LlmProviderError` 时变成带该失败码的 `LLM_PROVIDER_FAILED`；抛别的错误同样变成 `LLM_PROVIDER_FAILED`；返回非法结构则直接拒绝，不当作「未列出」。返回的 route 与 `stop` 数组都是新的冻结拷贝，调用方把它摊进 `ChatRequest` 时不会共享可变状态。

### 聚合

```text
call(request, { signal, onAttempt }):
  frozen = prepareRequest(request)               // 与 stream() 相同的校验、冻结与查找
  trace = { tried: [], attempts: 0 }
  parts = [], toolCalls = [], finishReason = undefined, usage = undefined
  for await (event of run(frozen, { signal, onAttempt }, trace)):
    'text-delta' -> parts.push(event.text)
    'tool-call'  -> toolCalls.push({ callId, name, arguments })
    'done'       -> finishReason = event.finishReason; usage = event.usage  // 忽略 event.reasoning
    'error'      -> throw LLM_PROVIDER_FAILED('llm call failed (tried <chain>): <code>: <message>', { code, message })
    'aborted'    -> throw LLM_PROVIDER_FAILED('llm call cancelled (tried <chain>): <code>: <message>', { code, message })
  return { text: parts.join(''), toolCalls, finishReason, usage? }
```

`call()` 和 `stream()` 一样校验并冻结请求，然后折叠同一条由策略驱动的流；它自己没有重试逻辑。文本直接拼接不加分隔，工具调用按到达顺序保留，最终 `done` 事件没带 `usage` 时回复里就没有该字段。终止保证意味着折叠不会在没有 `done` 也没有抛错的情况下结束。`run()` 里收集的 `trace` 只用于让失败消息列出尝试过的 route 链；`failure` 仍是最后一次失败的码与消息。`done` 事件上的推理块不参与折叠：回复形状仍然只有文本、工具调用、结束原因与可选 `usage`。

### attempt 执行与终止

```text
invoke(provider, request, route, signal):
  startedAt = now()
  firstTokenMs = undefined
  timing() = { durationMs: max(0, round(now() - startedAt)), firstTokenMs? }
  visible = false
  try:
    for await (event of provider.stream(request, signal)):
      done    -> return { outcome: 'completed', terminal: event, visible, timing: timing() }
      error   -> return { outcome: 'failed', failure: { code, message }, terminal: event, visible, timing: timing() }
      aborted -> return { outcome: 'cancelled', terminal: event, visible, timing: timing() }
      firstTokenMs ??= max(0, round(now() - startedAt))
      visible = true
      yield event
  catch error:
    event = failureEvent(route, error, signal)   // 信号已中止或是 AbortError 时是 aborted
    if aborted: return { outcome: 'cancelled', terminal: event, visible, timing: timing() }
    return { outcome: 'failed', failure: event, terminal: event, visible, timing: timing(),
             retryAfterMs? 来自抛出的 LlmProviderError }
  return { outcome: 'failed', code: 'PROVIDER_ERROR',
           message: 'provider stream ended without a terminal event', visible, timing: timing() }
```

`failureEvent()` 先判取消（`signal.aborted` 或 `AbortError`），再判 `LlmProviderError`（用它自己的码与消息），其余一律 `PROVIDER_ERROR`（消息形状 `provider "<id>" failed: <detail>`）。

计时属于 attempt 结局，而不只是报告：`invoke()` 在 attempt 开始时读一次起点，收到第一个非终止事件时（在 yield 之前）取第一次差值，收到终止事件时取最后一次差值。provider 抛错或没有终止事件就结束的 attempt 仍有 `durationMs`，全程没有任何事件的 attempt 只有它。构建了却从没被调用的 provider 不产结局，也就不产报告。`attemptReport()` 把计时拷进冻结的报告；注册表的 `now()` 是唯一时钟，测试替换它而不是真的睡。

终止事件不是直接 yield，而是作为返回值交给策略引擎——这正是重试安全的原因：引擎可以丢掉一次失败 attempt 的终止事件再试，而调用方什么都还没看到。`visible` 记录是否有非终止事件到达过调用方；已可见的失败立即转发，既不重试也不切 fallback。引擎一旦转发终止事件就关闭 provider 生成器；关闭过程中抛出的异常直接吞掉，不会变成第二条终止事件。

`backoff()` 计算 `min(baseDelayMs * 2^(index-1), maxDelayMs)`——`baseDelayMs` 默认 250，没给 `maxDelayMs` 时不设上限——并在 `RATE_LIMIT` 失败带 `retryAfterMs` 时取两者较大值。它通过调用方信号取消，因此等待中被取消会产出 `aborted` 终止事件，而不是再发起 attempt。

`AttemptGate` 每个 `ProviderId` 注册记录一个，由发往该 provider 的所有调用共享。`acquire(signal)` 给 attempt 一个配额，超限就按 FIFO 排队；`release()` 归还配额并推进队列。先判并发上限，再判滑动窗口；窗口由可注入的时钟驱动，因此整套机制不用真的等 60 秒就能测。

### 发现缓存

```text
refreshModels(provider, { signal? }):
  registration                                   -> throw LLM_NO_PROVIDER
  descriptor.probeModels                         -> throw LLM_DISCOVERY_UNSUPPORTED
  registration.configError                       -> throw LLM_PROVIDER_CONFIG
  signal 已中止                                   -> throw AbortError
  probe({ route: { provider }, config })         -> 保留 models、记 catalogError、throw LLM_PROVIDER_FAILED（failure = 探测码）
  modelCatalogError(result, 'discovered models') -> 保留 models、记 catalogError、throw LLM_PROVIDER_FAILED
  探测过程中被取消                                -> throw AbortError，缓存不动
  models = Object.freeze(result.map(normalizeModel)); 清掉 catalogError
  return models
```

探测输入没有 model：发现问的是「有哪些模型」，不针对其中某一个。注册表自己不会调探测、不把结果并进别处，也不做超出结构规则之外的厂商事实校验。失败的刷新是 `catalogError` 的唯一写入者，而且它从不缩短上一次的列表。

### 错误码

| 错误码 | 何时抛出 | 消息 |
|---|---|---|
| `LLM_INVALID_REQUEST` | 请求不过最小契约，或描述不过结构规则 | `invalid chat request: <失败的那条规则>`，或 `invalid provider descriptor: <失败的那个字段>` |
| `LLM_INVALID_CALL_CONFIG` | 调用参数校验失败、推理力度不在适配器给出的能力里，或 `maxTokens` 超过它的 `maxOutputTokens` | `invalid call config: <失败字段或上限>` |
| `LLM_NO_PROVIDER` | `route.provider` 没有注册，或 `refreshModels()` 点名了未知 provider | `no llm provider registered for "<provider>"` |
| `LLM_PROVIDER_CONFIG` | provider 已注册但配置被标为失败，包括 `policy` 非法 | `provider "<provider>" is not configured: <记录的原因>` |
| `LLM_PROVIDER_FAILED` | 链上全部 attempt 失败、发现/能力查询失败，或 `call()` 收到最终 `error`/`aborted` 终止事件 | 调用失败时是 `llm call failed (tried <routes>): <code>: <message>`，或终止事件的消息 |
| `LLM_DISCOVERY_UNSUPPORTED` | provider 的描述里没有 `probeModels` | `provider "<provider>" does not support model discovery` |

公开面上抛出的每个拒绝都是带这六个码之一的 `LlmError`，每个码的消息都点明失败的那个字段。错误来自终止事件或探测时，`LlmError.failure` 带着稳定的 `LlmFailureCode` 与消息，调用方不必解析文本。

### 不变量

- 请求校验与 provider 查找是同步的；格式错误的请求永远到不了 provider。`prepareCall()` 是异步的，因为要 await 适配器的 `resolveModel` 钩子。
- provider 收到的是每一层都冻结的深拷贝；它改不动调用方的数据。fallback 目标看到的是同一份冻结消息，只有 route 被换成它自己的 `{ provider, model }`。
- 每次真实 provider 调用只开一条 provider 流，只产一条 attempt 报告；一次逻辑调用在每个目标上最多尝试到重试次数用完。
- attempt 报告带整数计时，读自注册表可注入的 `now()`：每条被报告的 attempt 都有 `durationMs`，只有收到过至少一个非终止事件的 attempt 才有 `firstTokenMs`。
- 一次逻辑调用的配额按 attempt 记在它要发往的 provider 上，并被发往该 provider 的所有调用共享。
- 已产出事件的 attempt 不重试；可重试失败只有在没产出过事件时才继续重试。可见失败、不可重试失败或取消都在那里结束 attempt 序列。
- 只有一次逻辑调用的最后一个 attempt 产出终止事件：被重试或被替换掉的 attempt 不会把它们的 `error` 漏给调用方。
- 取消信号能取消排队中的 attempt、退避等待与进行中的 provider 调用；`aborted` 结局永远不重试、也不 fallback。
- 胜出 attempt 的流事件按 provider 的顺序、以同一批对象转发，不插入、不合并、不丢弃——直到终止事件，之后什么都不再转发。
- 每条被转发的流都以恰好一个终止事件结束：provider 自己的，或注册表从抛错、缺结尾、取消里补出来的。
- 终止事件不会重复：provider 发了两个终止事件时只转发第一个。
- 注册身份按次：注销一次较早的注册摘不掉较新的那个。
- 发现缓存只是元数据：它喂给 `listModels()`/`resolveModel()`，不在缓存里的 id 照样可以调用，没刷新过的 provider 贡献空列表。调用面问适配器的 `resolveModel` 钩子，从不读这份缓存。
- `configure()` 失败时保留上一份配置，只把该 provider 标为不可用；每次 `configure()` 调用都会先清空该 provider 的发现缓存。
- `prepareCall()` 把「没有钩子或返回 undefined」当作未列出，但钩子抛错或返回非法、id 不一致的能力属于 provider 失败，不是未列出。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `LlmRegistry`：注册、`mountProvider`、`configure`、`listProviders`、`listModels`、`resolveModel`（读缓存）、`refreshModels`（目录唯一写入路径）、`prepareCall`、`has`、`stream`、`streamResolved`、`call`、编排（`run`、`invoke`、`backoff`、`notify`）及经 `now()` 测得的 attempt 计时、可注入的 `now`/`wait` 接缝、`ctx.llm` 增强与默认导出 |
| [`src/validate.ts`](src/validate.ts) | 通用谓词：`invalid`（`LLM_INVALID_REQUEST`）、`isNonEmptyString`、`isStopList` |
| [`src/content.ts`](src/content.ts) | 消息正文形状：`isAttachmentRef`、`isFileAttachmentRef`、`assertValidContent`、`inlineImageData`、`imagePlaceholderText`、`filePlaceholderText` |
| [`src/message.ts`](src/message.ts) | 不可变消息构造器：`systemMessage`、`userMessage`、`assistantMessage`、`toolResultMessage` |
| [`src/request.ts`](src/request.ts) | `ChatRequest` 的拷贝/冻结与校验：`copyData`、`freezeData`、`assertValidRequest`、`assertValidControls` |
| [`src/failure.ts`](src/failure.ts) | provider 失败翻译：`providerFailure`、`isAbort`、`failureEvent`、`MISSING_TERMINAL`、`abortedEvent` |
| [`src/policy.ts`](src/policy.ts) | 重试/回退/限流机制：`chainOf`、`attemptReport`、`AttemptTiming`、`AttemptOutcome`、`AttemptGate`、`backoffDelayMs`、`abortError`、`throwIfAborted`、重试常量 |
| [`src/catalog.ts`](src/catalog.ts) | 端点发现缓存：`ProviderCatalog`、`EMPTY_CATALOG`、`normalizeModel`、`modelCatalogError` |
| [`src/provider.ts`](src/provider.ts) | provider 记录与配置校验：`EMPTY_CONFIG`、`ProviderDescriptor`、`ProviderRegistration`、`normalizeConfig`、`normalizeDescriptor`、`descriptorError`、`configError` |
| [`src/prepare.ts`](src/prepare.ts) | `prepareCallConfig`：向适配器取能力，以及 controls/配置/模型能力的合并顺序 |
| [`src/types.ts`](src/types.ts) | `ProviderId`、`ModelRoute`、`LlmRole`、`TextBlock`、`InlineImageBlock`、`AttachmentImageBlock`、`ImageBlock`、`FileBlock`、`ContentBlock`、`LlmContent`、`LlmMessage`、`ToolSchema`、`LlmUsage`、`ChatRequest`、`FinishReason`、`ToolCall`、`LlmAttemptReport`、`LlmCallOptions`、`LlmFailureCode`、`LlmProviderFailureCode`、`StreamEvent`、`ChatReply`、`LlmProvider`、`ProviderFactory`、`LlmInputModality`、`LlmSystemPromptUpdate`、`LlmReasoningEffort`、`LlmModelInfo`、`LlmProbeRoute`、`LlmModelProbeInput`、`LlmModelProbe`、`LlmModelResolveInput`、`LlmModelResolver`、`LlmRetryPolicy`、`LlmFallbackTarget`、`LlmLimitPolicy`、`LlmProviderPolicy`、`LlmProviderDescriptor`、`LlmProviderConfig`、`LlmProviderInfo`、`LlmCallControls`、`LlmPreparedCall`、`LlmProviderCreateInput`、`LlmProviderBuilder`、`LlmErrorCode`、`LlmProviderError`、`LlmError` |
| [`tests/llm.spec.ts`](tests/llm.spec.ts) | 四十四条契约测试，全部对着脚本化的 provider；策略与计时相关用例用假时钟的注册表子类，不产生真实等待 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数调用方看包级约定就够了；需要下面的机制时再读这些。

- [`src/types.ts`](src/types.ts)——这一层的全部形状，没有行为；注释解释了为什么 `model` 对注册表不透明，为什么目录项只承载结构、不承载厂商事实，为什么能力钩子收模型名加当前配置，以及为什么探测输入里没有 model。
- [`tests/llm.spec.ts`](tests/llm.spec.ts)——对着脚本化 provider 的四十四项契约：注册、描述挂载、发现缓存与失败保留、配置诊断、经适配器能力钩子组装调用参数、含内容块的校验、终止事件保证、失败码映射、透传、聚合、冻结、非普通对象拒绝、取消、fiber 作用域注册、刷新取消、重试分类与退避、fallback 链、按 attempt 的限流、attempt 报告与计时、不可变消息构造器、已解析图片流的转发与策略配置校验。
- [`src/message.ts`](src/message.ts)——四个构造器与它们共用的那一处形状检查：每种角色允许携带哪些字段，以及为什么在构造时就冻结比信任调用方更省事。
- [`../../llm/deepseek/src/index.ts`](../../llm/deepseek/src/index.ts)——用真实 HTTP API 填这个契约的 provider，`fetch` 可注入，因此仍然可测。

-----

<a id="model-experience"></a>
## 模型体验

本包在每次模型请求的路径上，但它不做任何格式化。模型看到什么由 provider 适配器决定；注册表唯一的保证是请求完整且未被改写地到达。

### 模型看到什么

调用方构造的消息，按调用方顺序，`role`、`content`、`toolCallId`、`name` 与 `toolCalls` 都保持原样；给出 `tools` 时是那张表，每个 `parameters` 对象原样透传；给出 `maxTokens`、`temperature`、`reasoningEffort` 与 `stop` 时一并交给 provider；`route.model` 作为模型名。注册表不加系统提示词、不加消息、不加工具、不加元数据，也不删任何东西：不去空白、不重排、不去重、不改写历史。`reasoningEffort` 在这里是不透明的——目录可以拦住它，但它的含义归 provider；`stop` 同样原样转发、不被解释。

### Token 影响

没有。本包不统计、不估算、不截断、不设上限；`maxTokens` 原样传递，回复里的 `usage` 是 provider 报的。图片字节同样不计数、不估算——视觉 token 是 provider 的账。`prepareCall()` 可以把适配器返回能力的 `maxOutputTokens` 物化成 `maxTokens`，但只写进它自己返回的对象——提示词里不注入任何东西，所以注册表本身贡献零 token。

### KV Cache 影响

自身没有。调用之间不保留缓存状态，消息数组被拷贝、冻结后原样转发，因此只要调用方的消息不变，实现前缀缓存的 provider 看到的就是内容稳定的前缀。缓存命中、未命中与过期都归 provider。

<a id="known-limitations"></a>
## 已知限制

这些是当前约定本身的约束，不是任务积压。

- **重试止于第一个可见事件。** 已经吐过文本或工具调用的 attempt 不会被重试、也不会被 fallback 目标接替；只有首事件之前的失败能切换。原因是保持一条逻辑流，不是重试预算。
- **fallback 链只由主 provider 声明。** 只读 `route.provider` 的策略；fallback 目标自己的 `fallback` 列表不会被遍历，链只有一层。
- **Retry-After 只在抛出的 `LlmProviderError` 上生效。** 这个字段在错误类上，不在 `StreamEvent` 上；provider 用 `error` 事件报 `RATE_LIMIT` 时只等指数退避。
- **没有抖动。** 退避是确定性的；同时失败的并发调用会同时重试。
- **限流状态只在内存里、按注册表。** `concurrency` 与滑动窗口在重启后归零，也不跨进程或跨注册表实例共享。
- **构建 provider 失败不产 attempt 报告。** 工厂或构建器抛错时该链位算失败、消耗该目标的重试次数并继续；因为没有真正调用 provider，`onAttempt` 看不到它。
- **attempt 计时包含消费时间。** `durationMs` 从 attempt 开始算到终止事件，而生成器在调用方处理每个被转发事件时是暂停的；慢的消费者会放大测得的耗时，`firstTokenMs` 是第一个被转发事件的时间，不是 provider 吐出第一个字节的时间。
- **流中途失败会丢掉聚合结果。** `call()` 直接拒绝，已经拿到的文本也没了；在意部分输出就用 `stream()`。
- **一个 provider 一个注册槽位。** 最后注册的生效；没有优先级列表，也没有多 provider 路由。
- **`has()` 不看模型。** 注册过的 provider 对任何模型名都答 `has()` 为真，包括它自己会拒绝的那些。
- **图片字节在本包之外解析。** `ImageBlock` 可以携带附件引用，但适配器只接受内联形状；通过 `ctx.attachments.read()` 解析引用是 `@new-harness/loop` 的职责。按请求的图片预算（token 优先、字节兜底）与 offload 也属于 `@new-harness/loop`，不在本包。
- **文件块从不变成字节。** `FileBlock` 只携带引用；loop 与适配器把它映射成 `[file <name|id>]` 文本。本包不读、不切分、不上传文件字节，也不从文档里抽取文本。
- **回复图片只走流。** `StreamEvent` 可以带 `image` 事件，但 `ChatReply` 没有图片字段，`call()` 会忽略它们。保存、寻址与回放回复图片属于 `@new-harness/loop`（经 `ctx.attachments`）。provider 给出的非 base64 图片来源报 `PROVIDER_ERROR`，不会静默丢掉。
- **推理只随终止事件返回。** 在 `done` 之前失败的流不带推理，`ChatReply` 没有推理字段，所以 `call()` 丢掉 `done.reasoning`。把 assistant 推理回放给 provider 由适配器负责：Anthropic 只发带 signature 的块、且只在本次请求开启 thinking 时发；OpenAI 兼容适配器从不回传推理。
- **只有 user 消息真正发送图片。** 适配器原生发送 user 的 `image` 块；在 `system`、`assistant` 与 `tool` 上换成 `imagePlaceholderText()`（`[image <id>]` / `[image <mediaType>]`），而不是发送 base64。图片从不被悄悄丢掉。
- **压缩预算只算文本。** 共用压缩包按文本字符计量；图片字节不计入预算，也不会被截断。
- **发现缓存不是白名单。** 没出现在 `models` 里的模型仍原样转发给 provider；它在调用面受什么校验取决于适配器的 `resolveModel` 钩子，`resolveModel()` 对它返回 `undefined`。
- **配置失败是 provider 级的。** 一次非法 `configure()` 就让整个 provider 不可用（`has()` 为 false，`stream()` 抛 `LLM_PROVIDER_CONFIG`）；没有按模型禁用，也没有降级路径。
- **不存密钥、不读环境。** 描述与配置只带环境变量名、不带值，注册表自己也从不读环境变量。
- **目录取决于端点。** 端点不提供模型列表，或 provider 还没刷新过，目录就是空的；空不是错误，也没有兜底清单。
- **刷新由调用方驱动。** `refreshModels()` 是唯一写入路径，注册表自己从不调它：没人刷新，缓存就一直是旧的；`configure()` 是清空缓存，不是重新填。
- **刷新失败不是调用失败。** 旧列表保留、`catalogError` 记下原因，`prepareCall()`/`stream()` 不受影响。
- **发现不进调用面。** 想让发现的模型事实进入调用面，适配器得从 `resolveModel` 钩子里返回它们；注册表从不把缓存项变成能力答案。
- **内置适配器不声明厂商能力事实。** DeepSeek、OpenAI 兼容与 Anthropic 挂载时没有 `resolveModel` 钩子，所以 `prepareCall()` 原样透传 controls、只应用 provider 配置默认值；`maxOutputTokens` 上限与 `reasoningEfforts` 校验只对自带钩子的适配器存在。
- **注册表只校验发现结果与能力结果的结构，不校验厂商事实。** 过得了目录规则的结果原样返回；id 不是字符串或可选字段不合法的结果整份拒绝。
- **不发明默认值。** 没给的 `contextWindow`、`maxOutputTokens`、`reasoningEfforts` 就保持缺失；`prepareCall()` 让这些值是 `undefined`，而不是猜一个。
- **`prepareCall()` 不改请求。** 它只返回值；把值放进 `ChatRequest` 是调用方自己摊进去的事。
- **请求数据必须是普通 JSON。** `Date`、`Map`、`Set`、`Buffer` 与类实例会以 `LLM_INVALID_REQUEST` 被拒绝，消息里点名出问题的路径；它们不会被静默转换，调用方必须在构造请求前把这类值序列化。
- **取消不由本包负责。** 信号原样转发；注册表既不中止也不翻译它，但会用它停下重试、fallback 切换、退避等待与排队中的 attempt；provider 因它停下时会产生 `aborted` 终止事件。
- **不跨 attempt 累计用量。** 胜出 attempt 的终止事件带 `usage` 时才拷贝过来；失败或被重试的 attempt 花的 token 不会合计进回复——它们通过 `onAttempt` 按 attempt 报告。
- **不执行工具。** `toolCalls` 只是数据；执行归工具执行器。
- **缺结尾只会被补，不会被修。** `stream()` 通过补一条 `PROVIDER_ERROR` 来保证有终止事件；它没法让坏掉的 provider 变成功。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁（以及 client workspace 检查）；`LlmRegistry`、`LlmError`、`LlmProviderError`、每个导出类型与四个消息构造器都写了 JSDoc，公开方法为每个参数和返回值都写了 `@param`/`@returns`。
- `npm test`——`packages/**/tests/*.spec.ts` 下的 node:test 契约；本包四十五条只用脚本化 provider，没有一条测试需要 key 或网络。策略与计时的用例继承 `LlmRegistry` 注入假时钟与记录式 `wait`，所以没有测试真的睡一次退避、60 秒窗口或一次计时测量。
- `package.json` 只导出 `.` → `src/index.ts`；`cordis` 是唯一的 peer dependency，本包不 import 别的包。
- 校验被刻意收得很窄：点明失败的那个字段就停，因为一个去猜模型语义的注册表得跟着每个 provider 一起改。发现缓存遵守同一条规则——只查结构，不发明厂商事实；策略校验同样只查结构：次数、延迟、id 与上限。
- 六个错误码让失败原因可区分：请求笔误是 `LLM_INVALID_REQUEST`，参数/配置/策略值不合法是对应的 config 码，“注册了但没配置成功”的 provider 报 `LLM_PROVIDER_CONFIG`，而没有探测函数的 provider 报 `LLM_DISCOVERY_UNSUPPORTED`，不是笼统失败。
- 终止与策略只有一处——`run()` 决定 attempt，`invoke()` 负责一次 attempt——所以适配器可以继续抛 `LlmProviderError`，同时让每个调用方拿到同一份“恰好一个终止事件”的契约；loop 或 UI 只要按 `event.type` 分支，不必在迭代外面包 try/catch。protected 的 `now()`/`wait()` 接缝只用于让测试驱动限流窗口与退避，不属于调用方契约；同一个接缝也喂给 attempt 报告里的 `firstTokenMs`/`durationMs`。

这里的交换是拿广度换深度：一个 provider 方法、六个错误码、一种冻结的请求形状，再加一份只含声明事实的目录，换来仓库里每个适配器面对同一套调用方契约。

</details>



