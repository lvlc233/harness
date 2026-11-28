---
description: "Anthropic Messages API provider：SSE 流式文本与 tool_use，映射工具结果，导出 createAnthropicProvider，外加按描述挂载用的 anthropicDescriptor 与 createAnthropicProviderFromConfig()。"
kind: "package-reference"
---

# @new-harness/llm-anthropic

[English](README.md) | 中文

## Summary

`@new-harness/llm-anthropic` 针对 Anthropic `/v1/messages` 流式 API 实现 harness 的 `LlmProvider`。它把 system 消息拆到顶层 `system`，把 assistant 工具调用映射成 `tool_use` block，把连续 tool 结果合并成一条 user 消息，并把 `input_json_delta` 分片聚合成完整的 `tool-call` 事件。为注册表的描述挂载路径，它还导出 `anthropicDescriptor`（身份、`ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`，以及空模型目录——模型由端点决定）与 `createAnthropicProviderFromConfig(input, options)`，它先读 `config.baseURL` / `config.apiKeyEnv`，再退回环境与描述默认值。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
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

### 按描述挂载

```text
import { anthropicDescriptor, createAnthropicProviderFromConfig } from '@new-harness/llm-anthropic'

ctx.llm.mountProvider(anthropicDescriptor, createAnthropicProviderFromConfig)
ctx.llm.configure('anthropic', {
  baseURL: 'https://gateway.example/anthropic', // 优先于 ANTHROPIC_BASE_URL 与默认值
  apiKeyEnv: 'GATEWAY_ANTHROPIC_KEY',           // 优先于 ANTHROPIC_API_KEY
  models: [{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }],
})
```

描述里的 `models` 故意为空：部署的端点决定有哪些模型，所以目录只在宿主通过 `config.models` 列出 id 时才增长。每次调用的解析顺序：

| 值 | 顺序 |
|---|---|
| base URL | `config.baseURL` → `ANTHROPIC_BASE_URL` → `https://api.anthropic.com` |
| API key | `options.apiKey` → `config.apiKeyEnv` 指定的变量 → `ANTHROPIC_API_KEY` |
| key 变量名 | `config.apiKeyEnv` → `ANTHROPIC_API_KEY`（缺 key 的报错文本也用它） |

`options.apiKey` 与 `options.fetch` 供宿主与测试固定 key 或保持离线。配置由 `mountProvider()` / `configure()` 校验；构建器不重复这份校验。

## Understand the implementation

请求带 `x-api-key` 与 `anthropic-version`，`max_tokens` 默认 4096，工具用 `input_schema`。SSE 事件逐行读取：`message_start` 给输入 usage，`content_block_delta` 产出文本或累积工具 JSON，`message_delta` 给 `stop_reason` 与输出 usage，流必须以结束原因收尾。结束原因映射 `tool_use`→`tool-calls`、`max_tokens`→`length`、其余→`stop`。`reasoningEffort` 刻意不读：Messages API 没有对应的请求字段，所以请求体永远不出现 `reasoning_effort` 或 `thinking` 键。`anthropicDescriptor` 与 `createAnthropicProviderFromConfig()` 只解析 base URL 与 key 来源，再调用 `createAnthropicProvider()`，因此按描述挂载与直接构造共用一份 wire 实现。

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md)——provider 接口与事件形状。
- [`@new-harness/llm-deepseek`](../deepseek/README.md)——另一个内置 provider。
- [`@new-harness/base`](../../bundle/base/README.md)——provider 注册。

## Model Experience

### What the model sees

相同的 prompt 与工具 schema，被翻译成 Anthropic 消息格式。工具结果是 `tool_result` block。

### Token effect

与 harness 记录一致；Anthropic 的 usage 映射成 `inputTokens`/`outputTokens`。

### KV Cache effect

不请求 Anthropic 缓存；每轮发送完整 prompt。

## Known Limitations and Deferred Work

- **没有 prompt caching。** 不使用 `cache_control`。
- **`reasoningEffort` 不映射。** `ChatRequest.reasoningEffort` 被忽略而不是翻译：Messages API 的请求体没有对应字段，也不请求 `thinking` block。需要扩展思考的宿主目前无法通过这个适配器表达。
- **目录默认为空。** `anthropicDescriptor.models` 是 `[]`，因为模型由端点决定；想让 `prepareCall()` 做校验的宿主通过 `config.models` 列出 id。目录为空时没有力度与 `maxTokens` 校验。
- **没有 thinking/redacted block。** 不请求、不暴露扩展思考。
- **工具参数错误退化成 `{}`。** 历史里非法 JSON 变成空对象。
- **没有图片或文档。** 只映射文本 block。
- **不重试、不限流。** 错误直接交给 loop。

## Dev Note

provider 只做协议。把映射留在这里，loop 永远不需要知道厂商形状；第二个 provider 也验证了这个 seam。`anthropicDescriptor` 与 `createAnthropicProviderFromConfig` 让描述挂载路径可用，同时不复制第二份协议；它们的契约测试注入 `fetch`，并在每次覆盖后恢复 `process.env`。
