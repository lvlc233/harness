---
description: "Generic OpenAI-compatible provider: any /chat/completions endpoint with configurable base URL, key env, headers, and name."
kind: "package-reference"
---

# @new-harness/llm-openai

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-openai` implements the OpenAI chat-completions streaming protocol once and lets hosts point it at any compatible endpoint: OpenAI, Ollama, vLLM, LM Studio, or a proxy. Base URL, key environment variable, extra headers, and the provider name are configurable. DeepSeek is now a thin preset over this class.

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

Base registers provider `openai` with `OPENAI_API_KEY` and `OPENAI_BASE_URL` (default `https://api.openai.com/v1`).

## Understand the implementation

Messages map to `system`/`user`/`assistant`/`tool` wire messages; assistant tool calls use `tool_calls` and tool results carry `tool_call_id`. Tools use the `function` shape. The request always streams with `stream_options.include_usage`. The SSE loop yields text deltas, accumulates tool-call fragments by index, maps `finish_reason`, then emits ordered `tool-call` events and one `done` with usage. The base URL is stripped of trailing slashes and appended with `/chat/completions`.

## Further Exploration

- [`@new-harness/llm-deepseek`](../deepseek/README.md) — a preset over this class.
- [`@new-harness/llm-anthropic`](../anthropic/README.md) — a non-OpenAI protocol.
- [`@new-harness/base`](../../bundle/base/README.md) — provider registration.

## Model Experience

### What the model sees

The same prompts and tool schemas, translated to the compatible wire format. What differs is the endpoint and model name.

### Token effect

Determined by the endpoint; usage fields are mapped when present.

### KV Cache effect

No provider-side caching is requested.

## Known Limitations and Deferred Work

- **Chat completions only.** No responses API, embeddings, or images.
- **No reasoning fields.** Provider-specific thinking blocks are ignored.
- **Usage is optional.** A server that omits usage yields `done` without it.
- **No retry, timeout, or rate-limit handling.**
- **One model per request.** Routing stays in the harness.

## Dev Note

This package exists so every OpenAI-compatible vendor shares one wire implementation. DeepSeek keeps its own package for configuration and naming, not a second copy of the protocol.
