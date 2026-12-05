---
description: "Anthropic Messages API provider: stream text and tool_use over SSE, map text and inline base64 image content blocks, map tool results, classify HTTP and protocol failures into stable LlmProviderError codes, and expose createAnthropicProvider plus anthropicDescriptor with endpoint model discovery and createAnthropicProviderFromConfig() for descriptor-based mounting."
kind: "package-reference"
---

# @new-harness/llm-anthropic

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-anthropic` implements the harness `LlmProvider` against Anthropic's `/v1/messages` streaming API. It splits system messages into the top-level `system` field, maps user content blocks to `text` and base64 `image` blocks, maps assistant tool calls to `tool_use` blocks, merges consecutive tool results into one user message, and turns `input_json_delta` chunks into complete `tool-call` events. Failures are thrown as `LlmProviderError` with a stable code — `MISSING_CREDENTIAL`, `AUTH`, `RATE_LIMIT`, `CONTEXT_WINDOW`, `INVALID_REQUEST`, or `PROVIDER_ERROR` — so the registry can turn them into a single `error` terminal event. For the registry's descriptor path it also exports `anthropicDescriptor` (identity, `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`, an empty model catalog because the endpoint decides the models, and a `probeModels` that asks `/v1/models`), `createAnthropicProviderFromConfig(input, options)`, and `probeAnthropicModels(options)` / `probeAnthropicModelsFromConfig(input, options)` for model discovery.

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

### Send an image with a user message

A `user` message may carry content blocks instead of a string. A text block becomes a `{ type: 'text', text }` block; an image block becomes a base64 image source:

```text
await provider.stream({ ...request, messages: [{
  role: 'user',
  content: [
    { type: 'text', text: 'What is in this picture?' },
    { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
  ],
}] })
// wire: { "role": "user", "content": [
//   { "type": "text", "text": "What is in this picture?" },
//   { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo=" } } ] }
```

A plain-string content keeps its string shape, so text-only requests are byte-identical. An empty block array, an unknown block type, a malformed image block, or an image anywhere but on a `user` message throws `LlmProviderError('INVALID_REQUEST')` before a request is sent; `system` and assistant content is reduced to its text blocks' concatenation.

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

The descriptor's `models` is empty on purpose: the deployed endpoint decides which models exist, so the catalog only grows when the host lists ids through `config.models`. That catalog is the display face. The call face is the descriptor's `resolveModel` hook, which `prepareCall()` awaits for one exact model: it returns the merged entry (config models over the empty descriptor catalog) or `undefined` for a model it does not know, and it is the seam to replace with a real listing/probe query later. Resolution order per call:

| Value | Order |
|---|---|
| base URL | `config.baseURL` → `ANTHROPIC_BASE_URL` → `https://api.anthropic.com` |
| API key | `options.apiKey` → the variable named by `config.apiKeyEnv` → `ANTHROPIC_API_KEY` |
| key variable name | `config.apiKeyEnv` → `ANTHROPIC_API_KEY` (also used in the missing-key message) |

`options.apiKey` and `options.fetch` exist so hosts and tests can pin a key or stay offline. `mountProvider()` / `configure()` validate the config; the builder does not repeat that check.

### Discover the endpoint's models

`anthropicDescriptor.probeModels` makes the provider discoverable through `ctx.llm.discoverModels('anthropic')`; the two exported functions are the same implementation for direct use:

```text
import { probeAnthropicModelsFromConfig } from '@new-harness/llm-anthropic'

const models = await ctx.llm.discoverModels('anthropic')
// or: await probeAnthropicModelsFromConfig({ route: { provider: 'anthropic' }, config })
```

The probe sends `GET {baseUrl}/v1/models` with `x-api-key` and `anthropic-version: 2023-06-01`, reads `data[].id`, and uses `display_name` as `label`. Base URL and key resolve exactly as they do for a chat call; failures use the same codes, so `--discover` can report `AUTH` or `MISSING_CREDENTIAL` per provider.

### Failure codes

| Situation | Code |
|---|---|
| no key in the option and none in the environment | `MISSING_CREDENTIAL` |
| HTTP 401 or 403, or an `authentication_error` / `permission_error` stream event | `AUTH` |
| HTTP 429, or a `rate_limit_error` stream event | `RATE_LIMIT` |
| HTTP 400 whose body matches `context`, `length`, or `token` | `CONTEXT_WINDOW` |
| any other 4xx, or an `invalid_request_error` stream event | `INVALID_REQUEST` |
| an empty or unknown content block, or an image outside a `user` message | `INVALID_REQUEST` |
| HTTP 5xx, network error, missing body, malformed SSE, `error` stream event, or no stop reason | `PROVIDER_ERROR` |

Abort stays an `AbortError` so the registry can mark it `ABORTED`; the adapter does not swallow or re-wrap it.

## Understand the implementation

The request sends `x-api-key` and `anthropic-version`, `max_tokens` defaults to 4096, and tools use `input_schema`. `stop` is forwarded as `stop_sequences` only when the caller set it. SSE events are read line-by-line: `message_start` gives input usage, `content_block_delta` yields text or accumulates tool JSON, `message_delta` gives `stop_reason` and output usage, and the stream must end with a stop reason. Stop reasons map `tool_use`→`tool-calls`, `max_tokens`→`length`, everything else→`stop`. `reasoningEffort` becomes a Messages API `thinking` block rather than a made-up `reasoning_effort` field: `low`/`medium`/`high`/`max` map to budgets 2048/4096/8192/16384, the budget is clamped below `max_tokens` (and left out entirely when it cannot reach the API minimum of 1024), and an effort with no table entry (such as `off`) leaves `thinking` out. While thinking is enabled the body omits `temperature`, because the API only accepts 1 while thinking is enabled; otherwise `temperature` is forwarded unchanged. `anthropicDescriptor` and `createAnthropicProviderFromConfig()` resolve base URL and key source, then call `createAnthropicProvider()`, so mounting by descriptor and constructing directly share one wire implementation.

`httpFailure(status, detail)` turns HTTP statuses into codes, and `streamFailure(type, message)` classifies in-stream `error` events (`authentication_error`, `rate_limit_error`, `request_too_large`, `invalid_request_error`); anything unknown becomes `PROVIDER_ERROR`. `probeAnthropicModels()` shares only the classification with the chat path: it sends `GET /v1/models`, has no body, and parses only ids and display names.

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md) — provider interface and event shapes.
- [`@new-harness/llm-deepseek`](../deepseek/README.md) — the other bundled provider.
- [`@new-harness/base`](../../bundle/base/README.md) — provider registration.

## Model Experience

### What the model sees

The same prompt and tool schemas, translated to Anthropic's message format. Tool results are `tool_result` blocks, and a user image arrives as a base64 `image` block.

### Token effect

Same inputs/outputs as the harness records; Anthropic's usage is mapped into `inputTokens`/`outputTokens`.

### KV Cache effect

Anthropic caching is not requested; each turn sends the full prompt.

## Known Limitations and Deferred Work

- **No prompt caching.** No `cache_control` blocks.
- **Extended thinking is request-only.** `reasoningEffort` maps to `thinking.budget_tokens` (low=2048, medium=4096, high=8192, max=16384, clamped below `max_tokens`; unknown ids such as `off` are not mapped), but thinking deltas are not surfaced as events. Enabling thinking also drops `temperature` from the body, because the API only accepts 1 while thinking is enabled.
- **The catalog is empty by default.** `anthropicDescriptor.models` is `[]` because the endpoint decides the models; a host that wants `prepareCall()` validation lists ids (with any facts) through `config.models`, which the `resolveModel` hook reads. With no resolved capabilities there is no effort or `maxTokens` validation.
- **Discovery reads ids and display names only.** Other fields from `/v1/models` are dropped, and discovered entries are returned to the caller rather than merged into the descriptor catalog or the `resolveModel` hook.
- **Model discovery times out after 10s by default.** `probeAnthropicModels()` and `probeAnthropicModelsFromConfig()` pass an `AbortSignal.timeout` of 10 000 ms to the `/v1/models` request; `timeoutMs` overrides it. A timeout is `PROVIDER_ERROR`, while an external abort stays an `AbortError`. Streaming chat calls still have no deadline.
- **No redacted thinking blocks.** Extended thinking is requested through a budget, but thinking/redacted blocks are not surfaced.
- **Tool argument errors degrade to `{}`.** Invalid JSON from history becomes an empty object.
- **Images are inline base64 and user-only.** An `image` block becomes a base64 `image` source inside the request — there is no upload, attachment reference, or request-byte budget — and an image on any role but `user` is `INVALID_REQUEST` instead of being dropped. Documents are still not mapped.
- **No retry or rate-limit handling.** The `RATE_LIMIT` code reports the condition; retrying is the caller's decision.
- **Bad SSE fails the stream.** A malformed event is `PROVIDER_ERROR` instead of being skipped, and error bodies keep their first 500 characters.

## Dev Note

The provider is protocol-only. Keeping the mapping here means the loop never learns vendor-specific shapes, and a second provider proves the seam. `anthropicDescriptor` and `createAnthropicProviderFromConfig` keep the descriptor path working without a second protocol copy; the failure-code table and both probe functions are covered by contract tests that inject `fetch` and restore `process.env` after every override.
