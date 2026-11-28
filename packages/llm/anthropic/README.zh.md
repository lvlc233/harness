---
description: "Anthropic Messages API provider：SSE 流式文本与 tool_use，映射工具结果，导出 createAnthropicProvider。"
kind: "package-reference"
---

# @new-harness/llm-anthropic

[English](README.md) | 中文

## Summary

`@new-harness/llm-anthropic` 针对 Anthropic `/v1/messages` 流式 API 实现 harness 的 `LlmProvider`。它把 system 消息拆到顶层 `system`，把 assistant 工具调用映射成 `tool_use` block，把连续 tool 结果合并成一条 user 消息，并把 `input_json_delta` 分片聚合成完整的 `tool-call` 事件。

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

## Understand the implementation

请求带 `x-api-key` 与 `anthropic-version`，`max_tokens` 默认 4096，工具用 `input_schema`。SSE 事件逐行读取：`message_start` 给输入 usage，`content_block_delta` 产出文本或累积工具 JSON，`message_delta` 给 `stop_reason` 与输出 usage，流必须以结束原因收尾。结束原因映射 `tool_use`→`tool-calls`、`max_tokens`→`length`、其余→`stop`。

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
- **没有 thinking/redacted block。** 不请求、不暴露扩展思考。
- **工具参数错误退化成 `{}`。** 历史里非法 JSON 变成空对象。
- **没有图片或文档。** 只映射文本 block。
- **不重试、不限流。** 错误直接交给 loop。

## Dev Note

provider 只做协议。把映射留在这里，loop 永远不需要知道厂商形状；第二个 provider 也验证了这个 seam。
