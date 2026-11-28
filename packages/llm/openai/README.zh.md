---
description: "通用 OpenAI 兼容 provider：任意 /chat/completions 端点，可配置 base URL、key 环境变量、请求头与名字；另带按描述挂载用的 descriptor 与 createOpenAIProviderFromConfig()。"
kind: "package-reference"
---

# @new-harness/llm-openai

[English](README.md) | 中文

## Summary

`@new-harness/llm-openai` 实现一次 OpenAI chat-completions 流式协议，让宿主指向任意兼容端点：OpenAI、Ollama、vLLM、LM Studio 或代理。base URL、key 环境变量、额外请求头与 provider 名都可配置。DeepSeek 只是这个类上的一个薄预设。为注册表的描述挂载路径，本包还导出 `openAIDescriptor`（身份、`OPENAI_BASE_URL` / `OPENAI_API_KEY`，以及空模型目录——模型由端点决定）与 `createOpenAIProviderFromConfig(input, options)`，它先读 `config.baseURL` / `config.apiKeyEnv`，再退回环境与描述默认值。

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
import { createOpenAICompatibleProvider } from '@new-harness/llm-openai'

const provider = createOpenAICompatibleProvider({
  baseUrl: 'http://localhost:11434/v1',
  apiKey: 'ollama',
})
```

base 注册 provider `openai`，读 `OPENAI_API_KEY` 与 `OPENAI_BASE_URL`（默认 `https://api.openai.com/v1`）。

### 按描述挂载

```text
import { createOpenAIProviderFromConfig, openAIDescriptor } from '@new-harness/llm-openai'

ctx.llm.mountProvider(openAIDescriptor, createOpenAIProviderFromConfig)
ctx.llm.configure('openai', {
  baseURL: 'http://localhost:11434/v1', // 优先于 OPENAI_BASE_URL 与默认值
  apiKeyEnv: 'OLLAMA_API_KEY',          // 优先于 OPENAI_API_KEY
  models: [{ id: 'qwen2.5:7b', label: 'Qwen2.5 7B' }], // 模型由宿主列出
})
```

描述里的 `models` 故意为空：宿主指向的 `/chat/completions` 端点决定有哪些模型，所以目录只在宿主通过 `config.models` 列出 id 时才增长。每次调用的解析顺序：

| 值 | 顺序 |
|---|---|
| base URL | `config.baseURL` → `OPENAI_BASE_URL` → `https://api.openai.com/v1` |
| API key | `options.apiKey` → `config.apiKeyEnv` 指定的变量 → `OPENAI_API_KEY` |
| key 变量名 | `config.apiKeyEnv` → `OPENAI_API_KEY`（缺 key 的报错文本也用它） |

`options.apiKey` 与 `options.fetch` 供宿主与测试固定 key 或保持离线。配置由 `mountProvider()` / `configure()` 校验；构建器不重复这份校验。

## Understand the implementation

消息映射成 `system`/`user`/`assistant`/`tool` wire 消息；assistant 工具调用用 `tool_calls`，工具结果带 `tool_call_id`。工具用 `function` 形状。请求总是流式并带 `stream_options.include_usage`，`reasoningEffort` 只在调用方给出时才作为 `reasoning_effort` 转发。SSE 循环产出文本增量、按 index 累积工具调用分片、映射 `finish_reason`，最后按顺序发 `tool-call` 事件与一个带 usage 的 `done`。base URL 去掉尾部斜杠后拼 `/chat/completions`。

`openAIDescriptor` 与 `createOpenAIProviderFromConfig()` 与类并列而不复制它：构建器只解析 base URL 与 key 来源，然后调用 `createOpenAICompatibleProvider({ name: 'openai' })`，因此两条挂载路径共用一份 wire 实现。

## Further Exploration

- [`@new-harness/llm-deepseek`](../deepseek/README.md)——这个类上的预设。
- [`@new-harness/llm-anthropic`](../anthropic/README.md)——非 OpenAI 协议。
- [`@new-harness/base`](../../bundle/base/README.md)——provider 注册。

## Model Experience

### What the model sees

相同的 prompt 与工具 schema，被翻译成兼容 wire 格式；区别只在端点与模型名。

### Token effect

由端点决定；存在 usage 字段时会被映射。

### KV Cache effect

不请求 provider 侧缓存。

## Known Limitations and Deferred Work

- **只支持 chat completions。** 没有 responses API、embedding 或图片。
- **`reasoningEffort` 只转发，不解释。** 给出时会变成 wire 上的 `reasoning_effort`；端点是否认这个字段是端点的事。响应里的推理/思考内容仍然不映射到任何事件。
- **目录默认为空。** `openAIDescriptor.models` 是 `[]`，因为模型由端点决定；想让 `prepareCall()` 做校验的宿主通过 `config.models` 列出 id。
- **空目录等于没有力度校验。** 目录为空时，`prepareCall()` 无法拿声明的力度校验 `reasoningEffort`，也无法给 `maxTokens` 设上限。
- **usage 可选。** 服务器不返回时 `done` 不带 usage。
- **不重试、不超时、不限流。**
- **一个请求一个模型。** 路由留在 harness。

## Dev Note

这个包存在，是为了让所有 OpenAI 兼容厂商共用一份 wire 实现。DeepSeek 保留自己的包用于配置与命名，而不是复制第二份协议。`openAIDescriptor`、`createOpenAIProviderFromConfig` 与 `reasoning_effort` 映射都有注入 `fetch` 的契约测试；碰 `process.env` 的测试会保存并恢复它。
