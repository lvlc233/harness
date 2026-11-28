---
description: "通用 OpenAI 兼容 provider：任意 /chat/completions 端点，可配置 base URL、key 环境变量、请求头与名字。"
kind: "package-reference"
---

# @new-harness/llm-openai

[English](README.md) | 中文

## Summary

`@new-harness/llm-openai` 实现一次 OpenAI chat-completions 流式协议，让宿主指向任意兼容端点：OpenAI、Ollama、vLLM、LM Studio 或代理。base URL、key 环境变量、额外请求头与 provider 名都可配置。DeepSeek 现在只是这个类上的一个薄预设。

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

## Understand the implementation

消息映射成 `system`/`user`/`assistant`/`tool` wire 消息；assistant 工具调用用 `tool_calls`，工具结果带 `tool_call_id`。工具用 `function` 形状。请求总是流式并带 `stream_options.include_usage`。SSE 循环产出文本增量、按 index 累积工具调用分片、映射 `finish_reason`，最后按顺序发 `tool-call` 事件与一个带 usage 的 `done`。base URL 去掉尾部斜杠后拼 `/chat/completions`。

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
- **没有 reasoning 字段。** provider 专属思考块被忽略。
- **usage 可选。** 服务器不返回时 `done` 不带 usage。
- **不重试、不超时、不限流。**
- **一个请求一个模型。** 路由留在 harness。

## Dev Note

这个包存在，是为了让所有 OpenAI 兼容厂商共用一份 wire 实现。DeepSeek 保留自己的包用于配置与命名，而不是复制第二份协议。
