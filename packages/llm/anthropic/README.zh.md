---
description: "Anthropic Messages API provider：SSE 流式文本与 tool_use，映射文本与内联 base64 图片内容块，映射工具结果，把 HTTP 与协议失败分类成稳定的 LlmProviderError 码，导出 createAnthropicProvider，外加带端点模型发现的 anthropicDescriptor 与按描述挂载用的 createAnthropicProviderFromConfig()。"
kind: "package-reference"
---

# @new-harness/llm-anthropic

[English](README.md) | 中文

## Summary

`@new-harness/llm-anthropic` 针对 Anthropic `/v1/messages` 流式 API 实现 harness 的 `LlmProvider`。它把 system 消息拆到顶层 `system`，把 user 内容块映射成 `text` 与 base64 `image` block，把 assistant 工具调用映射成 `tool_use` block，把连续 tool 结果合并成一条 user 消息，并把 `input_json_delta` 分片聚合成完整的 `tool-call` 事件。失败以 `LlmProviderError` 加稳定码抛出——`MISSING_CREDENTIAL`、`AUTH`、`RATE_LIMIT`、`CONTEXT_WINDOW`、`INVALID_REQUEST` 或 `PROVIDER_ERROR`——因此注册表能把它们变成一条 `error` 终止事件。为注册表的描述挂载路径，它还导出 `anthropicDescriptor`（身份、`ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`、不带模型清单，以及向 `/v1/models` 询问的 `probeModels`）、`createAnthropicProviderFromConfig(input, options)`，以及模型发现用的 `probeAnthropicModels(options)` / `probeAnthropicModelsFromConfig(input, options)`。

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
import { createAnthropicProvider } from '@new-harness/llm-anthropic'

const provider = createAnthropicProvider() // ANTHROPIC_API_KEY
```

CLI：

```sh
npm run chat -- --provider anthropic --model claude-sonnet-4-5
```

base 把它注册为 provider `anthropic`；传 `anthropicApiKey` 可覆盖环境变量。

### 用 user 消息发一张图片

`user` 消息可以用内容块代替字符串。文本块变成 `{ type: 'text', text }` block；图片块变成 base64 图片 source：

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
//   { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo=" } } ] }
```

字符串正文保持字符串形状，纯文本请求字节不变。空块数组、未知块类型、形状不对的图片块，以及不在 `user` 消息上的图片，都会在发请求之前抛 `LlmProviderError('INVALID_REQUEST')`；`system` 与 assistant 的正文会被压成文本块拼起来的那串。

### 按描述挂载

```text
import { anthropicDescriptor, createAnthropicProviderFromConfig } from '@new-harness/llm-anthropic'

ctx.llm.mountProvider(anthropicDescriptor, createAnthropicProviderFromConfig)
ctx.llm.configure('anthropic', {
  baseURL: 'https://gateway.example/anthropic', // 优先于 ANTHROPIC_BASE_URL 与默认值
  apiKeyEnv: 'GATEWAY_ANTHROPIC_KEY',           // 优先于 ANTHROPIC_API_KEY
})
await ctx.llm.refreshModels('anthropic')       // 这行之前目录是空的
```

描述故意不带模型清单：部署的端点决定有哪些模型，`refreshModels('anthropic')` 把 `probeModels` 报的内容缓存下来。调用面是另一条路：描述不声明 `resolveModel` 钩子，所以 `prepareCall()` 原样透传 controls、只应用 provider 配置默认值——这个适配器不声称任何厂商能力事实。每次调用的解析顺序：

| 值 | 顺序 |
|---|---|
| base URL | `config.baseURL` → `ANTHROPIC_BASE_URL` → `https://api.anthropic.com` |
| API key | `options.apiKey` → `config.apiKey`（宿主存下来的密钥）→ `config.apiKeyEnv` 指定的变量 → `ANTHROPIC_API_KEY` |
| key 变量名 | `config.apiKeyEnv` → `ANTHROPIC_API_KEY`（缺 key 的报错文本也用它） |

`options.apiKey` 与 `options.fetch` 供宿主与测试固定 key 或保持离线。配置由 `mountProvider()` / `configure()` 校验；构建器不重复这份校验。

### 刷新端点模型目录

`anthropicDescriptor.probeModels` 让 provider 可以被 `ctx.llm.refreshModels('anthropic')` 刷新；两个导出函数就是同一份实现的直接入口：

```text
import { probeAnthropicModelsFromConfig } from '@new-harness/llm-anthropic'

const models = await ctx.llm.refreshModels('anthropic')
// 或：await probeAnthropicModelsFromConfig({ route: { provider: 'anthropic' }, config })
```

探测发 `GET {baseUrl}/v1/models`，带 `x-api-key` 与 `anthropic-version: 2023-06-01`，读 `data[].id`，并把 `display_name` 用作 `label`。base URL 与 key 的解析和聊天调用完全一致；注册表缓存结构校验过的列表，失败用同一套码（所以 `providers --refresh` 能按 provider 报出 `AUTH` 或 `MISSING_CREDENTIAL`），刷新失败保留上一次的列表并记 `catalogError`。

### 失败码

| 情况 | 码 |
|---|---|
| 选项里没有 key，环境里也没有 | `MISSING_CREDENTIAL` |
| HTTP 401 或 403，或流内 `authentication_error` / `permission_error` | `AUTH` |
| HTTP 429，或流内 `rate_limit_error` | `RATE_LIMIT` |
| HTTP 400 且正文匹配 `context`、`length` 或 `token` | `CONTEXT_WINDOW` |
| 其它 4xx，或流内 `invalid_request_error` | `INVALID_REQUEST` |
| 空或未知的内容块，或不在 `user` 消息上的图片 | `INVALID_REQUEST` |
| HTTP 5xx、网络错误、缺少响应体、坏 SSE、流内 `error` 事件或没有 stop reason | `PROVIDER_ERROR` |

取消保持 `AbortError`，让注册表标成 `ABORTED`；适配器不吞、不重包。

## Understand the implementation

请求带 `x-api-key` 与 `anthropic-version`，`max_tokens` 默认 4096，工具用 `input_schema`。`stop` 只在调用方给出时作为 `stop_sequences` 转发。SSE 事件逐行读取：`message_start` 给输入 usage，`content_block_delta` 产出文本或累积工具 JSON，`message_delta` 给 `stop_reason` 与输出 usage，流必须以结束原因收尾。结束原因映射 `tool_use`→`tool-calls`、`max_tokens`→`length`、其余→`stop`。`reasoningEffort` 不写成臆造的 `reasoning_effort` 字段，而是翻成 Messages API 的 `thinking` block：`low`/`medium`/`high`/`max` 对应预算 2048/4096/8192/16384，预算会收敛到 `max_tokens` 以下（低于 API 下限 1024 时整个不映射），表里没有的力度（例如 `off`）同样不映射。thinking 增量按内容块累积——`thinking_delta` 追加正文，`signature_delta` 记录 signature——完成的块挂在 `done` 事件上作为 `reasoning` 返回。回放是反向映射：assistant 历史里的 `reasoning` 块按 `thinking` 块放在文本与 `tool_use` 之前，但只在本次请求开启 thinking、且块带 signature 时回传；没有 signature 的块跳过。开启 thinking 时请求体省略 `temperature`，因为开启 thinking 时 API 只接受 1；其余情况 `temperature` 原样透传。`anthropicDescriptor` 与 `createAnthropicProviderFromConfig()` 只解析 base URL 与 key 来源，再调用 `createAnthropicProvider()`，因此按描述挂载与直接构造共用一份 wire 实现。

`httpFailure(status, detail)` 把 HTTP 状态变成失败码，`streamFailure(type, message)` 分类流内 `error` 事件（`authentication_error`、`rate_limit_error`、`request_too_large`、`invalid_request_error`），认不出的归 `PROVIDER_ERROR`。`probeAnthropicModels()` 只与聊天路径共享分类：它发 `GET /v1/models`、没有请求体、只解析 id 与显示名。

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md)——provider 接口与事件形状。
- [`@new-harness/llm-deepseek`](../deepseek/README.md)——另一个内置 provider。
- [`@new-harness/base`](../../bundle/base/README.md)——provider 注册。

## Model Experience

### What the model sees

相同的 prompt 与工具 schema，被翻译成 Anthropic 消息格式。工具结果是 `tool_result` block。历史里的 assistant `reasoning` 块在本次请求开启 thinking 且块带 signature 时，按 `thinking` 块放在文本与 `tool_use` 之前回放。

### Token effect

与 harness 记录一致；Anthropic 的 usage 映射成 `inputTokens`/`outputTokens`。

### KV Cache effect

不请求 Anthropic 缓存；每轮发送完整 prompt。

## Known Limitations

- **没有 prompt caching。** 不使用 `cache_control`。
- **扩展思考只在 `done` 上暴露。** `reasoningEffort` 映射成 `thinking.budget_tokens`（low=2048、medium=4096、high=8192、max=16384，收敛到 `max_tokens` 以下；`off` 等未知力度不映射），累积的 thinking 增量作为 `done.reasoning` 返回；回放时只在本次请求开启 thinking 时把带 signature 的块按 `thinking` 块发回。开启 thinking 时不发 `temperature`，因为 API 只接受 1。
- **没有模型清单，也没有能力钩子。** `anthropicDescriptor` 既不声明 `models` 也不声明 `resolveModel`，所以 `prepareCall()` 无法校验 `reasoningEffort`、也无法限制 `maxTokens`；目录在刷新前是空的。
- **发现只读 id 与显示名。** `/v1/models` 的其它字段被丢掉，注册表缓存这份列表，不把它变成调用时能力。
- **发现结果不进调用面。** 想让调用面拿到事实，适配器得自己加 `resolveModel` 钩子。
- **模型探测默认 10 秒超时。** `probeAnthropicModels()` 与 `probeAnthropicModelsFromConfig()` 默认给 `/v1/models` 请求挂 `AbortSignal.timeout(10_000)`，可用 `timeoutMs` 覆盖；超时报 `PROVIDER_ERROR`，外部取消仍保持 `AbortError`。流式聊天调用仍然没有截止时间。
- **没有 redacted thinking block。** `redacted_thinking` 内容块不会被累积或回放，因此上一轮的加密推理会丢失。
- **工具参数错误退化成 `{}`。** 历史里非法 JSON 变成空对象。
- **图片是内联 base64，且只在 user 消息上。** `image` 块变成请求里的 base64 `image` source——没有上传、没有附件引用、没有请求字节预算——而 `user` 之外的角色带图片报 `INVALID_REQUEST`，不会被丢掉。文档仍然不映射。
- **不重试、不限流。** `RATE_LIMIT` 只报告情况；要不要重试是调用方的事。
- **坏 SSE 让整条流失败。** 非法事件是 `PROVIDER_ERROR`，不会被跳过；错误正文保留前 500 字符。

## Dev Note

provider 只做协议。把映射留在这里，loop 永远不需要知道厂商形状；第二个 provider 也验证了这个 seam。`anthropicDescriptor` 与 `createAnthropicProviderFromConfig` 让描述挂载路径可用，同时不复制第二份协议；失败码表与两个探测函数都由注入 `fetch` 的契约测试覆盖，每次覆盖后恢复 `process.env`。
