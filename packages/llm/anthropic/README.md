---
description: "Anthropic Messages API provider: stream text and tool_use over SSE, map tool results, and expose createAnthropicProvider plus anthropicDescriptor and createAnthropicProviderFromConfig() for descriptor-based mounting."
kind: "package-reference"
---

# @new-harness/llm-anthropic

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-anthropic` implements the harness `LlmProvider` against Anthropic's `/v1/messages` streaming API. It splits system messages into the top-level `system` field, maps assistant tool calls to `tool_use` blocks, merges consecutive tool results into one user message, and turns `input_json_delta` chunks into complete `tool-call` events. For the registry's descriptor path it also exports `anthropicDescriptor` (identity, `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`, and an empty model catalog because the endpoint decides the models) and `createAnthropicProviderFromConfig(input, options)`, which reads `config.baseURL` / `config.apiKeyEnv` before falling back to the environment and the descriptor default.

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

### Mount it by descriptor

```text
import { anthropicDescriptor, createAnthropicProviderFromConfig } from '@new-harness/llm-anthropic'

ctx.llm.mountProvider(anthropicDescriptor, createAnthropicProviderFromConfig)
ctx.llm.configure('anthropic', {
  baseURL: 'https://gateway.example/anthropic', // wins over ANTHROPIC_BASE_URL and the default
  apiKeyEnv: 'GATEWAY_ANTHROPIC_KEY',           // wins over ANTHROPIC_API_KEY
  models: [{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }],
})
```

The descriptor's `models` is empty on purpose: the deployed endpoint decides which models exist, so the catalog only grows when the host lists ids through `config.models`. Resolution order per call:

| Value | Order |
|---|---|
| base URL | `config.baseURL` → `ANTHROPIC_BASE_URL` → `https://api.anthropic.com` |
| API key | `options.apiKey` → the variable named by `config.apiKeyEnv` → `ANTHROPIC_API_KEY` |
| key variable name | `config.apiKeyEnv` → `ANTHROPIC_API_KEY` (also used in the missing-key message) |

`options.apiKey` and `options.fetch` exist so hosts and tests can pin a key or stay offline. `mountProvider()` / `configure()` validate the config; the builder does not repeat that check.

## Understand the implementation

The request sends `x-api-key` and `anthropic-version`, `max_tokens` defaults to 4096, and tools use `input_schema`. SSE events are read line-by-line: `message_start` gives input usage, `content_block_delta` yields text or accumulates tool JSON, `message_delta` gives `stop_reason` and output usage, and the stream must end with a stop reason. Stop reasons map `tool_use`→`tool-calls`, `max_tokens`→`length`, everything else→`stop`. `reasoningEffort` is deliberately not read: the Messages API has no matching request field, so the body never gains a `reasoning_effort` or `thinking` key. `anthropicDescriptor` and `createAnthropicProviderFromConfig()` resolve base URL and key source, then call `createAnthropicProvider()`, so mounting by descriptor and constructing directly share one wire implementation.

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
- **`reasoningEffort` is not mapped.** `ChatRequest.reasoningEffort` is ignored rather than translated: the Messages API request body has no corresponding field, and no `thinking` block is requested. A host that needs extended thinking cannot express it through this adapter yet.
- **The catalog is empty by default.** `anthropicDescriptor.models` is `[]` because the endpoint decides the models; a host that wants `prepareCall()` validation lists ids through `config.models`. With an empty catalog there is no effort or `maxTokens` validation.
- **No thinking/redacted blocks.** Extended thinking is not requested or surfaced.
- **Tool argument errors degrade to `{}`.** Invalid JSON from history becomes an empty object.
- **No images or documents.** Only text blocks are mapped.
- **No retry or rate-limit handling.** Errors surface to the loop.

## Dev Note

The provider is protocol-only. Keeping the mapping here means the loop never learns vendor-specific shapes, and a second provider proves the seam. `anthropicDescriptor` and `createAnthropicProviderFromConfig` keep the descriptor path working without a second protocol copy; their contract tests inject `fetch` and restore `process.env` after every override.
