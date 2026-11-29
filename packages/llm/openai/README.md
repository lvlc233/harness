---
description: "Generic OpenAI-compatible provider: any /chat/completions endpoint with configurable base URL, key env, headers, and name; maps text and inline base64 image content blocks onto the wire, classifies HTTP and protocol failures into stable LlmProviderError codes; ships a descriptor with endpoint model discovery plus createOpenAIProviderFromConfig() for descriptor-based mounting."
kind: "package-reference"
---

# @new-harness/llm-openai

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-openai` implements the OpenAI chat-completions streaming protocol once and lets hosts point it at any compatible endpoint: OpenAI, Ollama, vLLM, LM Studio, or a proxy. Base URL, key environment variable, extra headers, and the provider name are configurable. DeepSeek is a thin preset over this class. Failures are thrown as `LlmProviderError` with a stable code — `MISSING_CREDENTIAL`, `AUTH`, `RATE_LIMIT`, `CONTEXT_WINDOW`, `INVALID_REQUEST`, or `PROVIDER_ERROR` — so the registry can turn them into a single `error` terminal event instead of making callers parse messages. For the registry's descriptor path the package also exports `openAIDescriptor` (identity, `OPENAI_BASE_URL` / `OPENAI_API_KEY`, an empty model catalog because the endpoint decides the models, and a `probeModels` that asks the endpoint), `createOpenAIProviderFromConfig(input, options)`, and `probeOpenAIModels(options)` / `probeOpenAIModelsFromConfig(input, options)` for model discovery.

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

### Send an image with a user message

A `user` message may carry content blocks instead of a string. A text block becomes a `{ type: 'text', text }` part; an image block becomes an `image_url` part whose URL is `data:<mediaType>;base64,<data>`:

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
//   { "type": "image_url", "image_url": { "url": "data:image/png;base64,iVBORw0KGgo=" } } ] }
```

A plain-string content is still sent as a string, so text-only requests keep their exact bytes. An empty block array, an unknown block type, a malformed image block, or an image anywhere but on a `user` message throws `LlmProviderError('INVALID_REQUEST')` before a request is sent. `system`, `tool`, and assistant content is reduced to its text blocks' concatenation.

### Mount it by descriptor

```text
import { createOpenAIProviderFromConfig, openAIDescriptor } from '@new-harness/llm-openai'

ctx.llm.mountProvider(openAIDescriptor, createOpenAIProviderFromConfig)
ctx.llm.configure('openai', {
  baseURL: 'http://localhost:11434/v1', // wins over OPENAI_BASE_URL and the default
  apiKeyEnv: 'OLLAMA_API_KEY',          // wins over OPENAI_API_KEY
  models: [{ id: 'qwen2.5:7b', label: 'Qwen2.5 7B' }], // the host names the models it serves
})
```

The descriptor's `models` is empty on purpose: whatever `/chat/completions` endpoint the host points at decides which models exist, so the catalog only grows when the host lists ids through `config.models`. That catalog is the display face. The call face is the descriptor's `resolveModel` hook, which `prepareCall()` awaits for one exact model: it returns the merged entry (config models over the empty descriptor catalog) or `undefined` for a model it does not know. It is the seam to replace with a real listing/probe query later. Resolution order per call:

| Value | Order |
|---|---|
| base URL | `config.baseURL` → `OPENAI_BASE_URL` → `https://api.openai.com/v1` |
| API key | `options.apiKey` → the variable named by `config.apiKeyEnv` → `OPENAI_API_KEY` |
| key variable name | `config.apiKeyEnv` → `OPENAI_API_KEY` (also used in the missing-key message) |

`options.apiKey` and `options.fetch` exist so hosts and tests can pin a key or stay offline. `mountProvider()` / `configure()` validate the config; the builder does not repeat that check.

### Discover the endpoint's models

`openAIDescriptor.probeModels` makes the provider discoverable through `ctx.llm.discoverModels('openai')`; the two exported functions are the same implementation for direct use:

```text
import { probeOpenAIModelsFromConfig } from '@new-harness/llm-openai'

const models = await ctx.llm.discoverModels('openai')
// or: await probeOpenAIModelsFromConfig({ route: { provider: 'openai' }, config })
```

The probe sends `GET {baseUrl}/models` with `Authorization: Bearer <key>` and reads `data[].id`; base URL and key resolve exactly as they do for a chat call. Results are structure-checked by the registry, and a failure is an `LlmProviderError` with the same codes as a chat call, so `--discover` can report `AUTH` or `MISSING_CREDENTIAL` per provider.

### Failure codes

| Situation | Code |
|---|---|
| no key in the option and none in the environment | `MISSING_CREDENTIAL` |
| HTTP 401 or 403 | `AUTH` |
| HTTP 429 | `RATE_LIMIT` |
| HTTP 400 whose body matches `context`, `length`, or `token` | `CONTEXT_WINDOW` |
| any other 4xx | `INVALID_REQUEST` |
| an empty or unknown content block, or an image outside a `user` message | `INVALID_REQUEST` |
| HTTP 5xx, network error, missing body, malformed SSE, or no finish reason | `PROVIDER_ERROR` |

Abort stays an `AbortError` so the registry can mark it `ABORTED`; the adapter does not swallow or re-wrap it.

## Understand the implementation

Messages map to `system`/`user`/`assistant`/`tool` wire messages; a string content stays a string, while a block array maps to content parts (`text` to `text`, `image` to an `image_url` data URL); assistant tool calls use `tool_calls` and tool results carry `tool_call_id`. Tools use the `function` shape. The request always streams with `stream_options.include_usage`, `reasoningEffort` is forwarded as `reasoning_effort` only when the caller set it, and `stop` is forwarded as `stop` only when the caller set it. The SSE loop yields text deltas, accumulates tool-call fragments by index, maps `finish_reason`, then emits ordered `tool-call` events and one `done` with usage. The base URL is stripped of trailing slashes and appended with `/chat/completions`.

`httpFailure(status, detail)` is the single place that turns an HTTP status into a code; the stream path and the probe path share it, and `probeOpenAIModels()` shares nothing else with the chat call — it sends `GET`, has no body, and parses only ids. A chunk that is not valid JSON, a stream that ends without a finish reason, and a response with no body are all `PROVIDER_ERROR` rather than silent skips, because a truncated stream is a failure, not partial success.

`openAIDescriptor` and `createOpenAIProviderFromConfig()` sit beside the class without duplicating it: the builder only resolves base URL and key source, then calls `createOpenAICompatibleProvider({ name: 'openai' })`, so both mounting paths share one wire implementation.

## Further Exploration

- [`@new-harness/llm-deepseek`](../deepseek/README.md) — a preset over this class.
- [`@new-harness/llm-anthropic`](../anthropic/README.md) — a non-OpenAI protocol.
- [`@new-harness/base`](../../bundle/base/README.md) — provider registration.

## Model Experience

### What the model sees

The same prompts and tool schemas, translated to the compatible wire format. What differs is the endpoint and model name. A user message that carries an image arrives as its text parts plus an `image_url` data URL.

### Token effect

Determined by the endpoint; usage fields are mapped when present.

### KV Cache effect

No provider-side caching is requested.

## Known Limitations and Deferred Work

- **Chat completions only.** No responses API, embeddings, or image generation.
- **Images travel inline.** Image blocks become `data:` URLs inside the request; there is no upload, attachment reference, or request-byte budget, so a large image makes the request large.
- **Images are user-only.** An image block on `system`, `assistant`, or `tool` is `INVALID_REQUEST` instead of being dropped; tool results stay text.
- **Discovery reads ids only.** The `/models` response can carry more, but only `data[].id` is kept, and discovered entries are returned to the caller rather than merged into the registry catalog.
- **Model discovery times out after 10s by default.** `probeOpenAIModels()` and `probeOpenAIModelsFromConfig()` pass an `AbortSignal.timeout` of 10 000 ms to the `/models` request; `timeoutMs` overrides it. A timeout is `PROVIDER_ERROR`, while an external abort stays an `AbortError`. Streaming chat calls still have no deadline.
- **`reasoningEffort` is forwarded, not interpreted.** It becomes `reasoning_effort` on the wire when set; whether the endpoint honors it is the endpoint's business. Reasoning or thinking content in a response is still not mapped to any event.
- **The catalog is empty by default.** `openAIDescriptor.models` is `[]` because the endpoint decides the models; a host that wants `prepareCall()` validation lists ids (with any facts) through `config.models`, which the `resolveModel` hook reads.
- **No catalog means no effort validation.** With no resolved capabilities, `prepareCall()` cannot check `reasoningEffort` against declared efforts or cap `maxTokens`.
- **Discovery does not feed the call face.** Discovered entries are returned to the caller and are not merged into the descriptor catalog or the `resolveModel` hook.
- **Usage is optional.** A server that omits usage yields `done` without it.
- **Failure messages are truncated.** Error bodies keep their first 500 characters; a malformed SSE chunk fails the stream instead of being skipped.
- **No retry, timeout, or rate-limit handling on chat calls.** The `RATE_LIMIT` code reports the status; retrying is the caller's decision. Only model discovery has the 10-second deadline above.
- **One model per request.** Routing stays in the harness.

## Dev Note

This package exists so every OpenAI-compatible vendor shares one wire implementation. DeepSeek keeps its own package for configuration and naming, not a second copy of the protocol. `openAIDescriptor`, `createOpenAIProviderFromConfig`, `reasoning_effort` mapping, the failure-code table, and both probe functions carry contract tests with an injected `fetch`; tests that touch `process.env` save and restore it.
