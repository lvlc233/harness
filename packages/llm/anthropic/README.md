---
description: "Anthropic Messages API provider: stream text and tool_use over SSE, map tool results, and expose createAnthropicProvider."
kind: "package-reference"
---

# @new-harness/llm-anthropic

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-anthropic` implements the harness `LlmProvider` against Anthropic's `/v1/messages` streaming API. It splits system messages into the top-level `system` field, maps assistant tool calls to `tool_use` blocks, merges consecutive tool results into one user message, and turns `input_json_delta` chunks into complete `tool-call` events.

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

CLI:

```sh
npm run chat -- --provider anthropic --model claude-sonnet-4-5
```

The base composition registers it as provider `anthropic`; pass `anthropicApiKey` to override the environment.

## Understand the implementation

The request sends `x-api-key` and `anthropic-version`, `max_tokens` defaults to 4096, and tools use `input_schema`. SSE events are read line-by-line: `message_start` gives input usage, `content_block_delta` yields text or accumulates tool JSON, `message_delta` gives `stop_reason` and output usage, and the stream must end with a stop reason. Stop reasons map `tool_use`→`tool-calls`, `max_tokens`→`length`, everything else→`stop`.

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md) — provider interface and event shapes.
- [`@new-harness/llm-deepseek`](../deepseek/README.md) — the other bundled provider.
- [`@new-harness/base`](../../bundle/base/README.md) — provider registration.

## Model Experience

### What the model sees

The same prompt and tool schemas, translated to Anthropic's message format. Tool results are `tool_result` blocks.

### Token effect

Same inputs/outputs as the harness records; Anthropic's usage is mapped into `inputTokens`/`outputTokens`.

### KV Cache effect

Anthropic caching is not requested; each turn sends the full prompt.

## Known Limitations and Deferred Work

- **No prompt caching.** No `cache_control` blocks.
- **No thinking/redacted blocks.** Extended thinking is not requested or surfaced.
- **Tool argument errors degrade to `{}`.** Invalid JSON from history becomes an empty object.
- **No images or documents.** Only text blocks are mapped.
- **No retry or rate-limit handling.** Errors surface to the loop.

## Dev Note

The provider is protocol-only. Keeping the mapping here means the loop never learns vendor-specific shapes, and a second provider proves the seam.
