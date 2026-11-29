---
description: "DeepSeek 的 `LlmProvider`：`DeepSeekProvider` 与 `createDeepSeekProvider()`，外加带端点模型发现的 `deepseekDescriptor` 与按描述挂载用的 `createDeepSeekProviderFromConfig()`；把 `ChatRequest`（含文本与内联 base64 图片内容块）映射到 OpenAI 兼容的 `/chat/completions` 流式接口，再把 SSE 响应变回 `text-delta`、`tool-call` 与 `done` 事件，失败以稳定的 `LlmProviderError` 码报告。"
kind: "package-reference"
---

# @new-harness/llm-deepseek

[English](README.md) | 中文

## 概述

`@new-harness/llm-deepseek` 为 `@new-harness/llm` 的 `LlmProvider` 提供 DeepSeek 实现，走 OpenAI 兼容的 `POST /chat/completions` 流式接口。`DeepSeekProvider` 把 `ChatRequest` 映射成 wire 请求体，读回 SSE 响应，产出 `text-delta`、`tool-call` 与 `done` 事件；`createDeepSeekProvider()` 以函数形式构造同一个对象。失败以 `LlmProviderError` 加稳定码抛出——`MISSING_CREDENTIAL`、`AUTH`、`RATE_LIMIT`、`CONTEXT_WINDOW`、`INVALID_REQUEST` 或 `PROVIDER_ERROR`——注册表据此把它们变成一条 `error` 终止事件，调用方不必解析消息。为注册表的描述挂载路径，本包还导出 `deepseekDescriptor`（身份、环境变量名、两个有文档依据的模型 id，以及向 `GET {baseUrl}/models` 询问的 `probeModels`）、`createDeepSeekProviderFromConfig(input, options)`，以及模型发现用的 `probeDeepSeekModelsFromConfig(input, options)`。本包只做协议适配：不认识 agent、record、loop、重试、限流或路由，也从不自己注册；用 `ctx.llm.mountProvider(deepseekDescriptor, createDeepSeekProviderFromConfig)` 或 `ctx.llm.register('deepseek', () => createDeepSeekProvider())` 组合它。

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

### 挂载到 ctx.llm 后面

适配器不是 Cordis 服务；它是交给 `@new-harness/llm` 的 provider 值。

```text
import { Context } from 'cordis'
import LlmRegistry from '@new-harness/llm'
import { createDeepSeekProvider } from './src/index.ts'

const ctx = new Context()
await ctx.use(LlmRegistry)

ctx.llm.register('deepseek', () => createDeepSeekProvider())
// the key comes from DEEPSEEK_API_KEY

const reply = await ctx.llm.call({
  route: { provider: 'deepseek', model: 'deepseek-chat' },
  messages: [{ role: 'user', content: '你好' }],
})
```

### 按描述挂载

`deepseekDescriptor` 描述 provider 但没有任何密钥：身份、settings key、环境变量名，以及一个只列两个有文档依据的 id 与显示名的模型目录。它还带一个 `resolveModel` 钩子：`prepareCall()` await 它取某个精确模型的能力，返回的是合并结果（描述目录被 `config.models` 覆盖），不认识的模型返回 undefined。钩子是调用面，也是以后换成真实 listing/探测查询的接缝；`models` 目录仍是供 `/api/models` 与 UI 列目录用的展示面。`createDeepSeekProviderFromConfig()` 是注册表每次请求调用的构建器：

```text
import { deepseekDescriptor, createDeepSeekProviderFromConfig } from '@new-harness/llm-deepseek'

const dispose = ctx.llm.mountProvider(deepseekDescriptor, createDeepSeekProviderFromConfig)

ctx.llm.configure('deepseek', {
  baseURL: 'https://proxy.example/v1', // 优先于 DEEPSEEK_BASE_URL 与默认值
  apiKeyEnv: 'PROXY_API_KEY',          // 优先于 DEEPSEEK_API_KEY
})

const info = ctx.llm.listProviders()[0]
// info.models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' }]
```

构建器每次调用的解析顺序：

| 值 | 顺序 |
|---|---|
| base URL | `config.baseURL` → `DEEPSEEK_BASE_URL` → `https://api.deepseek.com` |
| API key | `options.apiKey` → `config.apiKeyEnv` 指定的变量 → `DEEPSEEK_API_KEY` |
| key 变量名 | `config.apiKeyEnv` → `DEEPSEEK_API_KEY`（缺 key 的报错文本也用它） |

`options.apiKey` 与 `options.fetch` 供宿主与测试固定 key 或保持离线；生产代码通常两者都不传。配置合法性由 `mountProvider()` / `configure()` 校验，不由这个构建器负责，所以非法配置不会走到它这里。

### 发现端点提供哪些模型

`ctx.llm.discoverModels('deepseek')` 调描述里的 `probeModels`，它复用 OpenAI 兼容的 `GET {baseUrl}/models` 实现，但 base URL 走 DeepSeek 的解析顺序：

```text
const models = await ctx.llm.discoverModels('deepseek')
// 端点报什么就是什么；这里不写死任何清单
```

探测带 `Authorization: Bearer <key>`，只读 `data[].id`，失败按与聊天调用相同的码分类。直接入口是 `probeDeepSeekModelsFromConfig(input, options)`，`options.fetch` 让测试保持离线。结果返回给调用方，不替换、也不扩充 `deepseekDescriptor.models`。

### 配置 provider

```text
const provider = new DeepSeekProvider({
  apiKey: process.env.DEEPSEEK_API_KEY, // or omit and let apiKeyEnv do the read
  apiKeyEnv: 'DEEPSEEK_API_KEY',        // default
  baseUrl: 'https://api.deepseek.com',  // default; trailing slashes are stripped
  fetch,                                // injection point for tests
})
```

| 选项 | 默认 | 含义 |
|---|---|---|
| `apiKey` | — | 直接给出的 key；给了就以它为准，不再看环境变量。 |
| `apiKeyEnv` | `DEEPSEEK_API_KEY` | `apiKey` 缺失时读取的环境变量名。 |
| `baseUrl` | `https://api.deepseek.com` | API 根地址；拼 `/chat/completions` 之前会去掉结尾斜杠。 |
| `fetch` | 全局 `fetch` | 实际使用的实现；测试靠注入它保持离线。 |

key 在每次 `stream()` 时解析，所以轮换过的环境变量对下一次调用生效；只有内联 `apiKey` 会固定一个值。

### 线上发出去的是什么

```text
POST {baseUrl}/chat/completions
content-type: application/json
authorization: Bearer <api key>

{
  "model": "<route.model>",
  "messages": [ ... ],
  "tools": [ ... ],                                // only when the request lists at least one
  "max_tokens": 64,                                // only when set
  "temperature": 0.2,                              // only when set
  "reasoning_effort": "high",                      // only when set
  "stop": ["END"],                                 // only when set
  "stream": true,
  "stream_options": { "include_usage": true }
}
```

| 请求侧 | Wire 形态 |
|---|---|
| 角色为 `system` 或 `user` 的消息 | `{ role, content }`，原样 |
| 带内容块的 user 消息 | `{ role: 'user', content: [parts] }`，每段是 `text` 段或带 `url: 'data:<mediaType>;base64,<data>'` 的 `image_url` 段；图片只在 `user` 上合法，空块或未知块报 `INVALID_REQUEST` |
| 带工具调用的 assistant 消息 | 正文为 `''` 时 `{ role: 'assistant', content: null }`，并加 `tool_calls: [{ id, type: 'function', function: { name, arguments } }]` |
| 不带工具调用的 assistant 消息 | `{ role: 'assistant', content }`，即使正文为空也原样保留 |
| `role: 'tool'` 消息 | `{ role: 'tool', content, tool_call_id: toolCallId }` |
| `tools` | `[{ type: 'function', function: { name, description, parameters } }]`；列表为空时整个字段不出现 |
| `maxTokens` / `temperature` / `reasoningEffort` / `stop` | `max_tokens` / `temperature` / `reasoning_effort` / `stop`；未给出时对应字段不出现 |

### 回来的是什么

```text
const provider = createDeepSeekProvider() // reads DEEPSEEK_API_KEY
for await (const event of provider.stream(request, controller.signal)) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  else if (event.type === 'tool-call') console.log(event.callId, event.name, event.arguments)
  else console.log(event.finishReason, event.usage)
}
```

- 每个非空的 `choices[0].delta.content` 在其 chunk 到达时立刻产出一条 `text-delta`。
- 工具调用的分片按 `delta.index` 归组；`id` 与 `function.name` 在首个分片给出，`function.arguments` 跨分片累加。拼好的调用在 SSE 流结束后、`done` 之前，按 index 升序产出。
- `finish_reason` 把 `tool_calls` 映射为 `tool-calls`、`length` 映射为 `length`，其余一律映射为 `stop`。
- `usage` 取最后一个带非空 `usage` 的 chunk；缺失的 `prompt_tokens` 或 `completion_tokens` 记为 `0`。
- `data: [DONE]` 结束整个流；不是合法 JSON 的 chunk 让整次调用以 `PROVIDER_ERROR` 失败——被截断的流不是部分成功。
- `fetch` 抛出的 `AbortError` 原样重抛，注册表据此把调用变成 `aborted` 终止事件。

### 失败

每个失败都是带稳定码的 `LlmProviderError`；注册表把它映射成一条 `error` 终止事件，从不让调用方去读文本。

| 情形 | 码 | 消息 |
|---|---|---|
| 选项里没有 key，环境里也没有 | `MISSING_CREDENTIAL` | `deepseek api key is missing: set <env> or pass apiKey` |
| HTTP 401 或 403 | `AUTH` | `deepseek request failed: HTTP <status> <响应体前 500 个字符>` |
| HTTP 429 | `RATE_LIMIT` | 同上形状 |
| HTTP 400 且正文匹配 `context`、`length` 或 `token` | `CONTEXT_WINDOW` | 同上形状 |
| 其它 4xx | `INVALID_REQUEST` | 同上形状 |
| HTTP 5xx、网络错误、缺少响应体、坏 SSE 或没有 finish reason | `PROVIDER_ERROR` | `deepseek request failed: <detail>`、`deepseek response has no body`、`deepseek stream contained a malformed SSE event` 或 `deepseek stream ended without a finish reason` |

中止不被捕获、包装或重试：它向上传播，由注册表分类成 `ABORTED`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

一个类、一个方法、不注册。`DeepSeekProvider` 只持有四个私有值——key、读取 key 的变量名、base URL 与 `fetch` 实现——`stream()` 就是双向直译：请求对象变成 wire 请求体，SSE chunk 变成 `StreamEvent`。所有厂商形状都关在这个文件里，因此 `@new-harness/llm` 保持 provider 中立，本包保持可替换。

### 描述与配置构造

`deepseekDescriptor` 基本是数据：它声明 `id: 'deepseek'`、显示名与 settings key、`https://api.deepseek.com`、两个环境变量名、恰好两条的目录——`{ id: 'deepseek-chat', label: 'DeepSeek Chat' }` 与 `{ id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' }`——一个从这份目录加 `config.models` 回答某个精确模型的 `resolveModel`，以及一个委托给共享 OpenAI 兼容探测的 `probeModels`。它刻意不声明 `contextWindow`、`maxOutputTokens`、`reasoningEfforts` 与模态：这些数值没有随包证据，所以目录写"未知"而不猜。展示面由注册表把这份目录与调用方给的 `config.models` 合并；调用面由 `resolveModel` 做同一次合并。

`createDeepSeekProviderFromConfig(input, options)` 是解析器，不是第二个适配器：它把当前 `config` 与环境合成构造器要的同一份 `DeepSeekOptions`，再调用 `createDeepSeekProvider()`。它不持有状态；注册表每次调用都构建一个 provider，所以改过的 `baseURL` 或轮换过的环境变量对下一次请求就生效。构建器不做配置校验——`mountProvider()` / `configure()` 在任何请求被构建之前就已经拒绝了非法值。

### wire 流程

```text
ChatRequest
  -> toWireMessage() per message, toWireTool() per tool, max_tokens/temperature/reasoning_effort/stop when set
  -> POST {baseUrl}/chat/completions   (stream: true, stream_options.include_usage)
  -> sseData(): split on blank lines, strip \r, keep data: payloads, join multi-line data
  -> per chunk: usage, content delta, tool_calls deltas keyed by index, finish_reason
  -> buffered tool-call events, sorted by index
  -> done { finishReason, usage? }
```

请求体每次调用构建一次；调用之间不缓存任何东西，也不保持连接。

### SSE 读取

`sseData()` 通过流式模式的 `TextDecoder` 读响应体，维护一个缓冲区，归一 `\r`，并按空行切出完整事件。事件内只保留以 `data:` 开头的行，切掉五个字符的前缀，对剩余部分去空白，多行 data 用换行连接。读取锁在 `finally` 里释放，所以被放弃或失败的读取不会漏流。

### 工具调用拼装

```text
chunk 1: index 0, id "call-1", name "read", arguments ""
chunk 2: index 0, arguments '{"path":'
chunk 3: index 0, arguments '"a.txt"}'
yield:   { type: 'tool-call', callId: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' }
```

累加器是一张以 wire index 为键的 `Map`，初值是 `call-<index>`，因此没带 `id` 的分片也有可用的 id。带 `id` 的分片覆盖它；带 name 的分片覆盖 name；arguments 永远追加。循环结束后按 index 升序逐个产出，再产出 `done`。始终没有 finish reason 的流会抛 `LlmProviderError`，而不是产出一条缺 `done` 的结束；解析不了的分片同样抛错，不会被跳过。

### 不变量

- 成功时恰好一条 `done` 事件，永远是最后一条，且只在看到 finish reason 时产出。
- 每个失败都以六个码之一的 `LlmProviderError` 离开适配器；注册表把它转成终止 `error` 事件。
- 只读 `choices[0]`；从不发送 `n`，所以这条路径上不可能有额外 choice。
- 文本增量按 chunk 逐条转发；适配器从不缓冲整段回复文本。
- 工具调用的 arguments 是各分片按到达顺序的原样拼接。
- 每次 `stream()` 一次 `fetch`；不重试、不退避、不复用连接。
- `stream: true` 与 `stream_options.include_usage` 永远在请求体里，所以这里没有非流式路径。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `deepseekDescriptor`、`resolveDeepSeekModel`、`createDeepSeekProviderFromConfig`、`probeDeepSeekModelsFromConfig`、`DeepSeekProvider`、`createDeepSeekProvider`、wire 消息与工具映射、SSE 读取、工具调用拼装 |
| [`src/types.ts`](src/types.ts) | `DeepSeekOptions` |
| [`tests/deepseek.spec.ts`](tests/deepseek.spec.ts) | 二十一条契约测试，全部注入 `fetch` |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

适配器只有一个文件；接下来读这些。

- [`src/index.ts`](src/index.ts)——全部翻译逻辑，包括描述、构建器、探测、SSE 读取与工具调用累加器。
- [`tests/deepseek.spec.ts`](tests/deepseek.spec.ts)——二十一条契约；`scriptedFetch` 与 `data()` 演示了不联网怎么脚本化一条 SSE 流，`expectFailure()`/`expectProbeFailure()` 把失败码钉住，`withEnv()` 演示配置构造相关的测试如何恢复 `process.env`。
- [`../../core/llm/src/index.ts`](../../core/llm/src/index.ts)——调用这个 provider 的注册表，包括调用方实际看到的错误归一。
- [DSH 参考实现](../../../../deepseek-harness/packages/llm/llm-deepseek/README.md)——参考实现里的 DeepSeek 适配器，可作对比。

-----

<a id="model-experience"></a>
## 模型体验

请求由本包写出，所以在调用方要求的范围内，模型看到什么由它决定。

### 模型看到什么

按调用方顺序一一映射的消息数组：`system` 与字符串正文的 `user` 原样，块正文的 `user` 变成文本片段加一个 `image_url` data URL，assistant 消息的 `toolCalls` 变成 OpenAI 的 `tool_calls`，tool 结果变成靠 `tool_call_id` 绑定的 `tool` 消息。工具声明把调用方的 name、description 与 JSON Schema `parameters` 原样透传，不做解读。模型名来自 `route.model`，`max_tokens`、`temperature` 与 `stop` 只在调用方给出时才发。适配器不加系统提示词、不加开场白、不加元数据；除了「带工具调用的空 assistant 消息正文置 null」这一条，它不改写任何东西。

### Token 影响

本地不统计也不截断。调用方设了 `max_tokens` 就带上，没设就不设上限，长度由 provider 决定。`usage` 从最后一个带它的 chunk 拷贝，缺字段记 `0`；适配器从不估算 token，也不裁剪增量。

### KV Cache 影响

DeepSeek 在服务端缓存提示词前缀，本适配器让这个前缀保持稳定：消息按调用方顺序发出，不改写、不注入开场白、不重排 tools，所以只在末尾追加的调用方会保住缓存前缀。适配器调用之间不持有任何缓存状态；每次 `stream()` 都发一个新建的请求体。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前适配器的约束，不是任务积压。

- **图片是内联 base64，且只在 user 消息上。** `image` 块变成请求里的 `image_url` data URL——没有上传、没有附件引用、没有请求字节预算——而 `user` 之外的角色带图片报 `INVALID_REQUEST`，不会被丢掉。
- **工具调用是缓冲的。** 因为 arguments 要跨分片累加，它们只在最后一条 SSE chunk 之后才产出；UI 无法展示 arguments 的流式到达。
- **只读一个 choice。** 只读 `choices[0]`，也从不发送 `n`；多出来的 choice 会被忽略。
- **finish reason 会塌缩。** 只有 `tool_calls` 与 `length` 保留；其他值，包括内容过滤这类厂商自定义值，都变成 `stop`。
- **不映射推理输出。** `reasoningEffort` 会作为 `reasoning_effort` 发出去，但返回 chunk 里的推理/思考内容不映射到任何事件。
- **目录只有 id 与 label。** `deepseekDescriptor.models` 只列 `deepseek-chat` 与 `deepseek-reasoner`，没有任何数值；`contextWindow`、`maxOutputTokens`、`reasoningEfforts` 与模态都是未知，所以在宿主通过 `config.models` 补上事实之前，`resolveModel` 没有力度可校验、也没有上限可执行。
- **目录不是白名单。** `prepareCall()` 把 `resolveModel` 钩子回答 undefined 的模型当未知而不是非法；目录之外的模型照样能到达这个适配器。
- **发现结果不会并进目录。** `probeDeepSeekModelsFromConfig()` 返回端点报的内容，但 `deepseekDescriptor.models` 与 `resolveModel` 都不变；想让发现的模型事实进入调用面，适配器得自己从钩子里返回它们。
- **模型探测默认 10 秒超时。** `probeDeepSeekModelsFromConfig()` 默认给 `/models` 请求挂 `AbortSignal.timeout(10_000)`，可用 `timeoutMs` 覆盖；超时报 `PROVIDER_ERROR`，外部取消仍保持 `AbortError`。流式聊天调用仍然没有截止时间。
- **构建器信任输入。** `createDeepSeekProviderFromConfig()` 假定注册表已校验过 `config`；直接用非法 `baseURL` 调用它，值会原样透传。
- **SSE 的 `event:` 字段被忽略。** 只读 `data:` 负载，多行 data 用换行连接；不是合法 JSON 的负载让整条流失败。
- **稳定码，固定消息。** `LlmProviderError.code` 是六个 `LlmFailureCode` 之一；消息文本是给人看的，可能随版本变化。
- **聊天调用没有重试、超时或退避。** 每次调用一次 `fetch`，一直不回的流式连接会挂到调用方中止为止；只有模型探测有上面的 10 秒截止时间。
- **没有非流式路径。** `stream: true` 与 `stream_options` 永远都会发。
- **HTTP 细节被截断。** 错误响应体只保留前 500 个字符，其余丢弃。
- **`usage` 可能缺席。** 适配器请求了 `include_usage`，但 provider 仍然不给时，产出的 `done` 就没有 `usage`。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁；`DeepSeekProvider`、`createDeepSeekProvider`、`deepseekDescriptor`、`createDeepSeekProviderFromConfig`、`probeDeepSeekModelsFromConfig` 与 `DeepSeekOptions` 都写了 JSDoc。
- `npm test`——`packages/**/tests/*.spec.ts` 下的 node:test 契约；本包二十一条都注入 `fetch`，没有一条需要 key 或网络。描述与配置构造相关的测试在每次覆盖前后保存并恢复 `process.env`。
- `package.json` 只导出 `.` → `src/index.ts`。它在 `src/index.ts` 完全不 import `cordis` 的情况下仍把 `cordis` 声明为 peer dependency：适配器是 provider 值，不是 Cordis 服务，这个依赖是为了包的布局而不是为了这段代码。
- 测试用 `data: <json>\n\n` 字符串拼 SSE 响应；加一条契约通常就是加一段脚本化的 chunk 序列，失败断言统一走 `expectFailure()`，所以契约是码而不是消息。

适配器是协议事实所在的地方。DeepSeek 的 wire 格式变化时，应该只有这一个文件改动——而它上面的注册表应该继续只看到 `text-delta`、`tool-call` 与 `done`。

</details>
