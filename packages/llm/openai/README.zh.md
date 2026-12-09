---
description: "通用 OpenAI 兼容 provider：任意 /chat/completions 端点，可配置 base URL、key 环境变量、请求头与名字；把文本与内联 base64 图片内容块映射到 wire 上，把 HTTP 与协议失败分类成稳定的 LlmProviderError 码；descriptor 带端点模型发现，另带按描述挂载用的 createOpenAIProviderFromConfig()。"
kind: "package-reference"
---

# @new-harness/llm-openai

[English](README.md) | 中文

## Summary

`@new-harness/llm-openai` 实现一次 OpenAI chat-completions 流式协议，让宿主指向任意兼容端点：OpenAI、Ollama、vLLM、LM Studio 或代理。base URL、key 环境变量、额外请求头与 provider 名都可配置。DeepSeek 只是这个类上的一个薄预设。失败以 `LlmProviderError` 加稳定码抛出——`MISSING_CREDENTIAL`、`AUTH`、`RATE_LIMIT`、`CONTEXT_WINDOW`、`INVALID_REQUEST` 或 `PROVIDER_ERROR`——因此注册表能把它们变成一条 `error` 终止事件，而不必让调用方解析消息。为注册表的描述挂载路径，本包还导出 `openAIDescriptor`（身份、`OPENAI_BASE_URL` / `OPENAI_API_KEY`、不带模型清单，以及向端点询问的 `probeModels`）、`createOpenAIProviderFromConfig(input, options)`，以及模型发现用的 `probeOpenAIModels(options)` / `probeOpenAIModelsFromConfig(input, options)`。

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
import { createOpenAICompatibleProvider } from '@new-harness/llm-openai'

const provider = createOpenAICompatibleProvider({
  baseUrl: 'http://localhost:11434/v1',
  apiKey: 'ollama',
})
```

base 注册 provider `openai`，读 `OPENAI_API_KEY` 与 `OPENAI_BASE_URL`（默认 `https://api.openai.com/v1`）。

### 用 user 消息发一张图片

`user` 消息可以用内容块代替字符串。文本块变成 `{ type: 'text', text }` 片段；图片块变成 `image_url` 片段，URL 是 `data:<mediaType>;base64,<data>`：

```text
await provider.stream({ ...request, messages: [{
  role: 'user',
  content: [
    { type: 'text', text: '这张图里是什么？' },
    { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
  ],
}] })
// wire: { "role": "user", "content": [
//   { "type": "text", "text": "这张图里是什么？" },
//   { "type": "image_url", "image_url": { "url": "data:image/png;base64,iVBORw0KGgo=" } } ] }
```

字符串正文仍然按字符串发，纯文本请求的字节不变。空块数组、未知块类型、形状不对的图片块，以及不在 `user` 消息上的图片，都会在发请求之前抛 `LlmProviderError('INVALID_REQUEST')`。`system`、`tool` 与 assistant 的正文会被压成文本块拼起来的那串。

### 按描述挂载

```text
import { createOpenAIProviderFromConfig, openAIDescriptor } from '@new-harness/llm-openai'

ctx.llm.mountProvider(openAIDescriptor, createOpenAIProviderFromConfig)
ctx.llm.configure('openai', {
  baseURL: 'http://localhost:11434/v1', // 优先于 OPENAI_BASE_URL 与默认值
  apiKeyEnv: 'OLLAMA_API_KEY',          // 优先于 OPENAI_API_KEY
})
await ctx.llm.refreshModels('openai')   // 这行之前目录是空的
```

描述故意不带模型清单：宿主指向的 `/chat/completions` 端点决定有哪些模型。`ctx.llm.refreshModels('openai')` 调 `probeModels` 并缓存结果；`listProviders()`、`listModels()` 与 `resolveModel()` 读的就是这份缓存。调用面是另一条路：描述不声明 `resolveModel` 钩子，所以 `prepareCall()` 原样透传 controls、只应用 provider 配置默认值——这个适配器不声称任何厂商能力事实。每次调用的解析顺序：

| 值 | 顺序 |
|---|---|
| base URL | `config.baseURL` → `OPENAI_BASE_URL` → `https://api.openai.com/v1` |
| API key | `options.apiKey` → `config.apiKey`（宿主存下来的密钥）→ `config.apiKeyEnv` 指定的变量 → `OPENAI_API_KEY` |
| key 变量名 | `config.apiKeyEnv` → `OPENAI_API_KEY`（缺 key 的报错文本也用它） |

`options.apiKey` 与 `options.fetch` 供宿主与测试固定 key 或保持离线。配置由 `mountProvider()` / `configure()` 校验；构建器不重复这份校验。

### 刷新端点模型目录

`openAIDescriptor.probeModels` 让 provider 可以被 `ctx.llm.refreshModels('openai')` 刷新；两个导出函数就是同一份实现的直接入口：

```text
import { probeOpenAIModelsFromConfig } from '@new-harness/llm-openai'

const models = await ctx.llm.refreshModels('openai')
// 或：await probeOpenAIModelsFromConfig({ route: { provider: 'openai' }, config })
```

探测发 `GET {baseUrl}/models`，带 `Authorization: Bearer <key>`，只读 `data[].id`；base URL 与 key 的解析和聊天调用完全一致。注册表对结果做结构校验并缓存，失败是按聊天调用同一套码分类的 `LlmProviderError`，所以 `providers --refresh` 能按 provider 报出 `AUTH` 或 `MISSING_CREDENTIAL`。刷新失败保留上一次的缓存列表并记 `catalogError`。

### 失败码

| 情况 | 码 |
|---|---|
| 选项里没有 key，环境里也没有 | `MISSING_CREDENTIAL` |
| HTTP 401 或 403 | `AUTH` |
| HTTP 429 | `RATE_LIMIT` |
| HTTP 400 且正文匹配 `context`、`length` 或 `token` | `CONTEXT_WINDOW` |
| 其它 4xx | `INVALID_REQUEST` |
| 空或未知的内容块，或不在 `user` 消息上的图片 | `INVALID_REQUEST` |
| HTTP 5xx、网络错误、缺少响应体、坏 SSE 或没有 finish reason | `PROVIDER_ERROR` |

取消保持 `AbortError`，让注册表标成 `ABORTED`；适配器不吞、不重包。

## Understand the implementation

消息映射成 `system`/`user`/`assistant`/`tool` wire 消息；字符串正文仍按字符串发，块数组映射成 content parts（`text` 到 `text`，`image` 到 `image_url` data URL）；assistant 工具调用用 `tool_calls`，工具结果带 `tool_call_id`。工具用 `function` 形状。请求总是流式并带 `stream_options.include_usage`，`reasoningEffort` 只在调用方给出时才作为 `reasoning_effort` 转发，`stop` 只在调用方给出时才作为 `stop` 转发。SSE 循环产出文本增量、按 index 累积工具调用分片、把 `delta.reasoning_content` 累积成一个完整推理块、映射 `finish_reason`，最后按顺序发 `tool-call` 事件与一个带 usage、并在有推理时带 `reasoning` 的 `done`。assistant 历史里的 `reasoning` 块默认被丢掉，永不回传 wire；打开 `replayReasoning` 时改写成 `reasoning_content` 字段回传（思考模式要求这样做，见 `@new-harness/llm-deepseek`）。base URL 去掉尾部斜杠后拼 `/chat/completions`。

`httpFailure(status, detail)` 是 HTTP 状态变失败码的唯一位置；流路径与探测路径共用它，而 `probeOpenAIModels()` 除它之外与聊天调用不共享任何东西——它发 `GET`、没有请求体、只解析 id。不是合法 JSON 的分片、没有 finish reason 就结束的流、没有响应体的响应都算 `PROVIDER_ERROR`，而不是被静默跳过：被截断的流是失败，不是部分成功。

`openAIDescriptor` 与 `createOpenAIProviderFromConfig()` 与类并列而不复制它：构建器只解析 base URL 与 key 来源，然后调用 `createOpenAICompatibleProvider({ name: 'openai' })`，因此两条挂载路径共用一份 wire 实现。

## Further Exploration

- [`@new-harness/llm-deepseek`](../deepseek/README.md)——这个类上的预设。
- [`@new-harness/llm-anthropic`](../anthropic/README.md)——非 OpenAI 协议。
- [`@new-harness/base`](../../bundle/base/README.md)——provider 注册。

## Model Experience

### What the model sees

相同的 prompt 与工具 schema，被翻译成兼容 wire 格式；区别只在端点与模型名。带图片的 user 消息会以文本片段加一个 `image_url` data URL 的形式到达。assistant 历史里的推理块不回放：兼容 wire 没有承载它们的字段。

### Token effect

由端点决定；存在 usage 字段时会被映射。

### KV Cache effect

不请求 provider 侧缓存。

## Known Limitations

- **只支持 chat completions。** 没有 responses API、embedding，也没有图片生成。
- **图片是内联的。** 图片块变成请求里的 `data:` URL；没有上传、没有附件引用、也没有请求字节预算，图片越大请求越大。
- **图片只在 user 消息上。** `system`、`assistant`、`tool` 上的图片块报 `INVALID_REQUEST`，而不是被丢掉；工具结果仍是文本。
- **发现只读 id。** `/models` 响应可能带更多字段，但只保留 `data[].id`；注册表缓存这份列表，不把它变成调用时能力。
- **模型探测默认 10 秒超时。** `probeOpenAIModels()` 与 `probeOpenAIModelsFromConfig()` 默认给 `/models` 请求挂 `AbortSignal.timeout(10_000)`，可用 `timeoutMs` 覆盖；超时报 `PROVIDER_ERROR`，外部取消仍保持 `AbortError`。流式聊天调用仍然没有截止时间。
- **`reasoningEffort` 只转发，不解释。** 给出时会变成 wire 上的 `reasoning_effort`；端点是否认这个字段是端点的事。响应里的 `reasoning_content` 累积成 `done.reasoning`（一块，没有 signature），而 assistant 历史里的 `reasoning` 块被丢掉、永不回传。
- **没有模型清单，也没有能力钩子。** `openAIDescriptor` 既不声明 `models` 也不声明 `resolveModel`，所以 `prepareCall()` 无法拿声明的力度校验 `reasoningEffort`，也无法给 `maxTokens` 设上限；目录在刷新前是空的。
- **发现结果不进调用面。** 发现的列表是注册表缓存的展示元数据；想让调用面拿到事实，适配器得自己加 `resolveModel` 钩子。
- **usage 可选。** 服务器不返回时 `done` 不带 usage。
- **错误消息会截断。** 错误正文保留前 500 字符；坏 SSE 分片让整条流失败，而不是被跳过。
- **聊天调用不重试、不超时、不限流。** `RATE_LIMIT` 只报告状态；要不要重试是调用方的事。只有模型探测有上面的 10 秒截止时间。
- **一个请求一个模型。** 路由留在 harness。

## Dev Note

这个包存在，是为了让所有 OpenAI 兼容厂商共用一份 wire 实现。DeepSeek 保留自己的包用于配置与命名，而不是复制第二份协议。`openAIDescriptor`、`createOpenAIProviderFromConfig`、`reasoning_effort` 映射、失败码表与两个探测函数都有注入 `fetch` 的契约测试；碰 `process.env` 的测试会保存并恢复它。
