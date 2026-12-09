---
description: "Generic OpenAI-compatible provider: any /chat/completions endpoint with configurable base URL, key env, headers, and name; maps text and inline base64 image content blocks onto the wire, classifies HTTP and protocol failures into stable LlmProviderError codes; ships a descriptor with endpoint model discovery plus createOpenAIProviderFromConfig() for descriptor-based mounting."
kind: "package-reference"
---

# @new-harness/llm-openai

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-openai` implements the OpenAI chat-completions streaming protocol once and lets hosts point it at any compatible endpoint: OpenAI, Ollama, vLLM, LM Studio, or a proxy. Base URL, key environment variable, extra headers, and the provider name are configurable. DeepSeek is a thin preset over this class. Failures are thrown as `LlmProviderError` with a stable code — `MISSING_CREDENTIAL`, `AUTH`, `RATE_LIMIT`, `CONTEXT_WINDOW`, `INVALID_REQUEST`, or `PROVIDER_ERROR` — so the registry can turn them into a single `error` terminal event instead of making callers parse messages. For the registry's descriptor path the package also exports `openAIDescriptor` (identity, `OPENAI_BASE_URL` / `OPENAI_API_KEY`, no model list, and a `probeModels` that asks the endpoint), `createOpenAIProviderFromConfig(input, options)`, and `probeOpenAIModels(options)` / `probeOpenAIModelsFromConfig(input, options)` for model discovery.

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
})
await ctx.llm.refreshModels('openai')   // the catalog is empty before this line
```

The descriptor carries no model list on purpose: whatever `/chat/completions` endpoint the host points at decides which models exist. `ctx.llm.refreshModels('openai')` calls `probeModels` and caches the answer; `listProviders()`, `listModels()`, and `resolveModel()` read that cache. The call face is separate: the descriptor declares no `resolveModel` hook, so `prepareCall()` passes controls through and provider configuration defaults apply — this adapter makes no vendor capability claims. Resolution order per call:

| Value | Order |
|---|---|
| base URL | `config.baseURL` → `OPENAI_BASE_URL` → `https://api.openai.com/v1` |
| API key | `options.apiKey` → `config.apiKey` (a key stored by the host) → the variable named by `config.apiKeyEnv` → `OPENAI_API_KEY` |
| key variable name | `config.apiKeyEnv` → `OPENAI_API_KEY` (also used in the missing-key message) |

`options.apiKey` and `options.fetch` exist so hosts and tests can pin a key or stay offline. `mountProvider()` / `configure()` validate the config; the builder does not repeat that check.

### Refresh the endpoint's model directory

`openAIDescriptor.probeModels` makes the provider discoverable through `ctx.llm.refreshModels('openai')`; the two exported functions are the same implementation for direct use:

```text
import { probeOpenAIModelsFromConfig } from '@new-harness/llm-openai'

const models = await ctx.llm.refreshModels('openai')
// or: await probeOpenAIModelsFromConfig({ route: { provider: 'openai' }, config })
```

The probe sends `GET {baseUrl}/models` with `Authorization: Bearer <key>` and reads `data[].id`; base URL and key resolve exactly as they do for a chat call. The registry structure-checks the result and caches it, and a failure is an `LlmProviderError` with the same codes as a chat call, so `providers --refresh` can report `AUTH` or `MISSING_CREDENTIAL` per provider. A failed refresh keeps the previous cached list and records `catalogError`.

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

Messages map to `system`/`user`/`assistant`/`tool` wire messages; a string content stays a string, while a block array maps to content parts (`text` to `text`, `image` to an `image_url` data URL); assistant tool calls use `tool_calls` and tool results carry `tool_call_id`. Tools use the `function` shape. The request always streams with `stream_options.include_usage`, `reasoningEffort` is forwarded as `reasoning_effort` only when the caller set it, and `stop` is forwarded as `stop` only when the caller set it. The SSE loop yields text deltas, accumulates tool-call fragments by index, accumulates `delta.reasoning_content` into one complete reasoning block, maps `finish_reason`, then emits ordered `tool-call` events and one `done` carrying usage and, when present, `reasoning`. Assistant `reasoning` blocks from history are dropped by default and never sent back on the wire; with `replayReasoning` enabled they are sent as a `reasoning_content` field instead, which thinking mode requires (see `@new-harness/llm-deepseek`). The base URL is stripped of trailing slashes and appended with `/chat/completions`.

`httpFailure(status, detail)` is the single place that turns an HTTP status into a code; the stream path and the probe path share it, and `probeOpenAIModels()` shares nothing else with the chat call — it sends `GET`, has no body, and parses only ids. A chunk that is not valid JSON, a stream that ends without a finish reason, and a response with no body are all `PROVIDER_ERROR` rather than silent skips, because a truncated stream is a failure, not partial success.

`openAIDescriptor` and `createOpenAIProviderFromConfig()` sit beside the class without duplicating it: the builder only resolves base URL and key source, then calls `createOpenAICompatibleProvider({ name: 'openai' })`, so both mounting paths share one wire implementation.

## Further Exploration

- [`@new-harness/llm-deepseek`](../deepseek/README.md) — a preset over this class.
- [`@new-harness/llm-anthropic`](../anthropic/README.md) — a non-OpenAI protocol.
- [`@new-harness/base`](../../bundle/base/README.md) — provider registration.

## Model Experience

### What the model sees

The same prompts and tool schemas, translated to the compatible wire format. What differs is the endpoint and model name. A user message that carries an image arrives as its text parts plus an `image_url` data URL. Assistant reasoning blocks from history are not replayed: the compatible wire has no reasoning field to send them in.

### Token effect

Determined by the endpoint; usage fields are mapped when present.

### KV Cache effect

No provider-side caching is requested.

## Known Limitations

- **Chat completions only.** No responses API, embeddings, or image generation.
- **Images travel inline.** Image blocks become `data:` URLs inside the request; there is no upload, attachment reference, or request-byte budget, so a large image makes the request large.
- **Images are user-only.** An image block on `system`, `assistant`, or `tool` is `INVALID_REQUEST` instead of being dropped; tool results stay text.
- **Discovery reads ids only.** The `/models` response can carry more, but only `data[].id` is kept, and the registry caches that list without turning it into call-time capabilities.
- **Model discovery times out after 10s by default.** `probeOpenAIModels()` and `probeOpenAIModelsFromConfig()` pass an `AbortSignal.timeout` of 10 000 ms to the `/models` request; `timeoutMs` overrides it. A timeout is `PROVIDER_ERROR`, while an external abort stays an `AbortError`. Streaming chat calls still have no deadline.
- **`reasoningEffort` is forwarded, not interpreted.** It becomes `reasoning_effort` on the wire when set; whether the endpoint honors it is the endpoint's business. Response `reasoning_content` is accumulated into `done.reasoning` (one block, no signature), while assistant `reasoning` blocks from history are dropped and never sent back.
- **No model list and no capability hook.** `openAIDescriptor` declares neither `models` nor `resolveModel`, so `prepareCall()` cannot check `reasoningEffort` against declared efforts or cap `maxTokens`; the catalog is empty until refreshed.
- **Discovery does not feed the call face.** The discovered list is display metadata cached by the registry; an adapter that wants call-time facts must add its own `resolveModel` hook.
- **Usage is optional.** A server that omits usage yields `done` without it.
- **Failure messages are truncated.** Error bodies keep their first 500 characters; a malformed SSE chunk fails the stream instead of being skipped.
- **No retry, timeout, or rate-limit handling on chat calls.** The `RATE_LIMIT` code reports the status; retrying is the caller's decision. Only model discovery has the 10-second deadline above.
- **One model per request.** Routing stays in the harness.

## Dev Note

This package exists so every OpenAI-compatible vendor shares one wire implementation. DeepSeek keeps its own package for configuration and naming, not a second copy of the protocol. `openAIDescriptor`, `createOpenAIProviderFromConfig`, `reasoning_effort` mapping, the failure-code table, and both probe functions carry contract tests with an injected `fetch`; tests that touch `process.env` save and restore it.
