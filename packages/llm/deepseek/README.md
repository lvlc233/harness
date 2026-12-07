---
description: "The DeepSeek `LlmProvider`: `DeepSeekProvider`, `createDeepSeekProvider()`, plus `deepseekDescriptor` with endpoint model discovery and `createDeepSeekProviderFromConfig()` for mounting it by descriptor; maps a `ChatRequest` (including text and inline base64 image content blocks) onto the OpenAI-compatible `/chat/completions` streaming endpoint, turns the SSE response back into `text-delta`, `tool-call`, and `done` events, and reports failures as `LlmProviderError` with stable codes."
kind: "package-reference"
---

# @new-harness/llm-deepseek

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-deepseek` implements `@new-harness/llm`'s `LlmProvider` for DeepSeek's OpenAI-compatible `POST /chat/completions` streaming endpoint. `DeepSeekProvider` maps a `ChatRequest` onto the wire body, reads the SSE response, and yields `text-delta`, `tool-call`, and `done` events; `createDeepSeekProvider()` builds the same object as a function. Failures are thrown as `LlmProviderError` with a stable code — `MISSING_CREDENTIAL`, `AUTH`, `RATE_LIMIT`, `CONTEXT_WINDOW`, `INVALID_REQUEST`, or `PROVIDER_ERROR` — so the registry turns them into a single `error` terminal event and callers never parse messages. For the registry's descriptor path the package also exports `deepseekDescriptor` (identity, env variable names, and a `probeModels` that asks `GET {baseUrl}/models`; it carries no model list), `createDeepSeekProviderFromConfig(input, options)`, and `probeDeepSeekModelsFromConfig(input, options)` for model discovery. The package is a protocol adapter only: it knows nothing about agents, records, loops, retries, rate limits, or routing, and it never registers itself; compose it with `ctx.llm.mountProvider(deepseekDescriptor, createDeepSeekProviderFromConfig)` or `ctx.llm.register('deepseek', () => createDeepSeekProvider())`.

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

### Mount it behind ctx.llm

The adapter is not a Cordis service; it is a provider value handed to `@new-harness/llm`.

```text
import { Context } from 'cordis'
import LlmRegistry from '@new-harness/llm'
import { createDeepSeekProvider } from './src/index.ts'

const ctx = new Context()
await ctx.use(LlmRegistry)

ctx.llm.register('deepseek', () => createDeepSeekProvider())
// the key comes from DEEPSEEK_API_KEY

const reply = await ctx.llm.call({
  route: { provider: 'deepseek', model: 'deepseek-chat' },
  messages: [{ role: 'user', content: '你好' }],
})
```

### Mount it by descriptor

`deepseekDescriptor` describes the provider without any secret: identity, settings key, env variable names, and a `probeModels` that asks the endpoint. It carries no model list and no capability hook: the catalog exists only after `ctx.llm.refreshModels('deepseek')` discovers it, and `prepareCall()` passes controls through with provider configuration defaults. `createDeepSeekProviderFromConfig()` is the builder the registry calls once per request:

```text
import { deepseekDescriptor, createDeepSeekProviderFromConfig } from '@new-harness/llm-deepseek'

const dispose = ctx.llm.mountProvider(deepseekDescriptor, createDeepSeekProviderFromConfig)

ctx.llm.configure('deepseek', {
  baseURL: 'https://proxy.example/v1', // wins over DEEPSEEK_BASE_URL and the default
  apiKeyEnv: 'PROXY_API_KEY',          // wins over DEEPSEEK_API_KEY
})

await ctx.llm.refreshModels('deepseek') // the catalog is empty before this line
const info = ctx.llm.listProviders()[0]
// info.models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] — exactly what GET /models returned
```

Resolution order inside the builder, per call:

| Value | Order |
|---|---|
| base URL | `config.baseURL` → `DEEPSEEK_BASE_URL` → `https://api.deepseek.com` |
| API key | `options.apiKey` → the variable named by `config.apiKeyEnv` → `DEEPSEEK_API_KEY` |
| key variable name | `config.apiKeyEnv` → `DEEPSEEK_API_KEY` (also used in the missing-key message) |

`options.apiKey` and `options.fetch` exist so hosts and tests can pin a key or stay offline; production code normally omits both. Config validity is checked by `mountProvider()` / `configure()`, not by this builder, so an invalid config never reaches it.

### Refresh the endpoint's model directory

`ctx.llm.refreshModels('deepseek')` calls the descriptor's `probeModels`, which reuses the OpenAI-compatible `GET {baseUrl}/models` implementation with DeepSeek's base URL resolution:

```text
const models = await ctx.llm.refreshModels('deepseek')
// whatever the endpoint reports; nothing is hard-coded here, and the result is cached
const cached = ctx.llm.listModels('deepseek') // the same list
```

The probe sends `Authorization: Bearer <key>`, reads `data[].id`, and classifies failures with the same codes as a chat call. The direct form is `probeDeepSeekModelsFromConfig(input, options)`, where `options.fetch` keeps tests offline. A failed refresh keeps the previous cached list and records `catalogError`; `configure()` empties the cache.

### Configure the provider

```text
const provider = new DeepSeekProvider({
  apiKey: process.env.DEEPSEEK_API_KEY, // or omit and let apiKeyEnv do the read
  apiKeyEnv: 'DEEPSEEK_API_KEY',        // default
  baseUrl: 'https://api.deepseek.com',  // default; trailing slashes are stripped
  fetch,                                // injection point for tests
})
```

| Option | Default | Meaning |
|---|---|---|
| `apiKey` | — | The key given inline; when present it wins over the environment. |
| `apiKeyEnv` | `DEEPSEEK_API_KEY` | The variable read when `apiKey` is absent. |
| `baseUrl` | `https://api.deepseek.com` | The API root; trailing slashes are stripped before `/chat/completions` is appended. |
| `fetch` | the global `fetch` | The implementation to call; the tests use this to stay offline. |

The key is resolved on every `stream()`, so a rotated environment variable applies to the next call; only an inline `apiKey` pins a value.

### What goes on the wire

```text
POST {baseUrl}/chat/completions
content-type: application/json
authorization: Bearer <api key>

{
  "model": "<route.model>",
  "messages": [ ... ],
  "tools": [ ... ],                                // only when the request lists at least one
  "max_tokens": 64,                                // only when set
  "temperature": 0.2,                              // only when set
  "reasoning_effort": "high",                      // only when set
  "stop": ["END"],                                 // only when set
  "stream": true,
  "stream_options": { "include_usage": true }
}
```

| Request side | Wire form |
|---|---|
| `messages` with role `system` or `user` | `{ role, content }`, unchanged |
| user message with content blocks | `{ role: 'user', content: [parts] }` where each part is a `text` part or an `image_url` part carrying `url: 'data:<mediaType>;base64,<data>'`; images are accepted only on `user`, and an empty or unknown block is `INVALID_REQUEST` |
| assistant message with tool calls | `{ role: 'assistant', content: null }` when the content is `''`, plus `tool_calls: [{ id, type: 'function', function: { name, arguments } }]` |
| assistant message without tool calls | `{ role: 'assistant', content }`, kept verbatim even when empty |
| `role: 'tool'` message | `{ role: 'tool', content, tool_call_id: toolCallId }` |
| `tools` | `[{ type: 'function', function: { name, description, parameters } }]`; the field is omitted when the list is empty |
| `maxTokens` / `temperature` / `reasoningEffort` / `stop` | `max_tokens` / `temperature` / `reasoning_effort` / `stop`; each field is omitted when unset |

Assistant `reasoning` blocks from history are replayed as `reasoning_content`: thinking mode requires the previous turn's reasoning text back verbatim and rejects the request without it. `delta.reasoning_content` from the response is the reverse direction and is accumulated into `done.reasoning`.

### What comes back

```text
const provider = createDeepSeekProvider() // reads DEEPSEEK_API_KEY
for await (const event of provider.stream(request, controller.signal)) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  else if (event.type === 'tool-call') console.log(event.callId, event.name, event.arguments)
  else console.log(event.finishReason, event.usage, event.reasoning)
}
```

- A `text-delta` is yielded for each non-empty `choices[0].delta.content` as soon as its chunk arrives.
- `choices[0].delta.reasoning_content` is accumulated in arrival order and attached to `done` as one `{ type: 'reasoning', text }` block (no signature); it is not yielded as a separate event.
- Tool-call fragments are keyed by `delta.index`; `id` and `function.name` arrive on the first fragment and `function.arguments` accumulates across fragments. Every assembled call is yielded after the SSE stream ends, in index order, before `done`.
- `finish_reason` maps `tool_calls` to `tool-calls`, `length` to `length`, and anything else to `stop`.
- `usage` is taken from the last chunk that carries a non-null `usage`; a missing `prompt_tokens` or `completion_tokens` counts as `0`.
- `data: [DONE]` ends the stream; a chunk that is not valid JSON fails the whole call with `PROVIDER_ERROR`, because a truncated stream is not partial success.
- An `AbortError` from `fetch` is rethrown unchanged, so the registry can turn the call into an `aborted` terminal event.

### Failures

Every failure is an `LlmProviderError` with a stable code; the registry maps it to an `error` terminal event and never asks the caller to read the text.

| Situation | Code | Message |
|---|---|---|
| no key in the option and none in the environment | `MISSING_CREDENTIAL` | `deepseek api key is missing: set <env> or pass apiKey` |
| HTTP 401 or 403 | `AUTH` | `deepseek request failed: HTTP <status> <first 500 characters of the body>` |
| HTTP 429 | `RATE_LIMIT` | same shape |
| HTTP 400 whose body matches `context`, `length`, or `token` | `CONTEXT_WINDOW` | same shape |
| any other 4xx | `INVALID_REQUEST` | same shape |
| HTTP 5xx, network error, missing body, malformed SSE, or no finish reason | `PROVIDER_ERROR` | `deepseek request failed: <detail>`, `deepseek response has no body`, `deepseek stream contained a malformed SSE event`, or `deepseek stream ended without a finish reason` |

Abort is not caught, wrapped, or retried: it propagates and is classified by the registry as `ABORTED`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

One class, one method, no registration. `DeepSeekProvider` holds four private values — key, key variable name, base URL, and the `fetch` implementation — and `stream()` is a straight translation in both directions: request objects into a wire body, SSE chunks into `StreamEvent`s. Everything vendor-shaped lives in this file, so `@new-harness/llm` stays provider-neutral and this package stays replaceable.

### Descriptor and config construction

`deepseekDescriptor` is mostly data: it declares `id: 'deepseek'`, the label and settings key, `https://api.deepseek.com`, the two env variable names, and a `probeModels` that delegates to the shared OpenAI-compatible probe. It declares no model list and no `resolveModel` hook: the registry's discovery cache is the only catalog, so the adapter never claims vendor facts it cannot prove, and `prepareCall()` treats every model as unlisted.

`createDeepSeekProviderFromConfig(input, options)` is a resolver, not a second adapter: it turns the current `config` plus the environment into the same `DeepSeekOptions` the constructor takes, then calls `createDeepSeekProvider()`. It holds no state, and because the registry builds a provider per call, a changed `baseURL` or a rotated env variable applies to the next request. The builder does not validate config — `mountProvider()` / `configure()` already rejected malformed values before any request is built.

### Wire flow

```text
ChatRequest
  -> toWireMessage() per message, toWireTool() per tool, max_tokens/temperature/reasoning_effort/stop when set
  -> POST {baseUrl}/chat/completions   (stream: true, stream_options.include_usage)
  -> sseData(): split on blank lines, strip \r, keep data: payloads, join multi-line data
  -> per chunk: usage, content delta, reasoning_content, tool_calls deltas keyed by index, finish_reason
  -> buffered tool-call events, sorted by index
  -> done { finishReason, usage?, reasoning? }
```

The body is built once per call; nothing is cached between calls and no connection is held.

### SSE reading

`sseData()` reads the response body through a `TextDecoder` in streaming reads, keeps a buffer, normalizes `\r`, and cuts complete events on a blank line. Within an event it keeps only lines starting with `data:`, slices the five-character prefix, trims the rest, and joins a multi-line data field with newlines. The reader lock is released in a `finally`, so an abandoned or failed read does not leak the stream.

### Tool-call assembly

```text
chunk 1: index 0, id "call-1", name "read", arguments ""
chunk 2: index 0, arguments '{"path":'
chunk 3: index 0, arguments '"a.txt"}'
yield:   { type: 'tool-call', callId: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' }
```

The accumulator is a `Map` keyed by the wire index and starts at `call-<index>` so a fragment without an `id` still has a usable id. A fragment that carries `id` overwrites it; a fragment that carries a name overwrites the name; arguments always append. After the loop the calls are emitted in ascending index order, then `done`. A stream that never produced a finish reason throws an `LlmProviderError` instead of yielding a `done` without one, and a chunk that fails to parse throws instead of being skipped.

### Invariants

- Exactly one `done` event on success, always last, and only when a finish reason was seen.
- Every failure leaves the adapter as an `LlmProviderError` with one of the six codes; the registry converts it to a terminal `error` event.
- Only `choices[0]` is read; `n` is never sent, so extra choices cannot exist on this path.
- Text deltas are forwarded one chunk at a time; the adapter never buffers the response text.
- Tool-call arguments are the exact concatenation of the fragments in arrival order.
- One `fetch` per `stream()`; no retry, no backoff, no connection reuse.
- `stream: true` and `stream_options.include_usage` are always in the body, so there is no non-streaming path here.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `deepseekDescriptor`, `createDeepSeekProviderFromConfig`, `probeDeepSeekModelsFromConfig`, `DeepSeekProvider`, `createDeepSeekProvider`, wire message and tool mapping, the SSE reader, tool-call assembly |
| [`src/types.ts`](src/types.ts) | `DeepSeekOptions` |
| [`tests/deepseek.spec.ts`](tests/deepseek.spec.ts) | The twenty-one contract tests, all with an injected `fetch` |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The adapter is one file; these are the places to read next.

- [`src/index.ts`](src/index.ts) — the whole translation, including the descriptor, the builder, the probe, the SSE reader and the tool-call accumulator.
- [`tests/deepseek.spec.ts`](tests/deepseek.spec.ts) — twenty-one contracts; `scriptedFetch` and `data()` show how to script an SSE stream without a network, `expectFailure()`/`expectProbeFailure()` pin the failure codes, and `withEnv()` shows how the config-construction tests restore `process.env`.
- [`../../core/llm/src/index.ts`](../../core/llm/src/index.ts) — the registry this provider is called through, including the error normalization a caller actually sees.
- [DSH reference implementation](../../../../deepseek-harness/packages/llm/llm-deepseek/README.md) — the DeepSeek adapter in the reference implementation, for comparison.

-----

<a id="model-experience"></a>
## Model Experience

This package writes the request, so it decides what the model sees — within what the caller asked for.

### What the model sees

The messages array in caller order, mapped one-to-one: `system` and string-content `user` messages unchanged, a block-content `user` message as its text parts plus an `image_url` data URL, assistant messages with their `toolCalls` as OpenAI `tool_calls`, tool results as `tool` messages bound by `tool_call_id`. The tools declaration passes the caller's name, description, and JSON Schema `parameters` through unread. The model name comes from `route.model`, and `max_tokens`, `temperature`, and `stop` are sent only when the caller set them. The adapter adds no system prompt, no preamble, and no metadata, and it rewrites nothing beyond the null-content rule for an empty assistant message that carries tool calls.

### Token effect

Nothing is counted or truncated locally. The request carries `max_tokens` when the caller set it and no cap otherwise, so length is the provider's decision. `usage` is copied from the final chunk that carried it, with missing fields counted as `0`, and the adapter never estimates tokens or trims deltas.

### KV Cache effect

DeepSeek caches prompt prefixes server-side, and this adapter keeps that prefix stable: messages go out in caller order with no rewriting, no injected preamble, and no reordering of tools, so a caller that appends only at the end keeps the cached prefix. The adapter holds no cache state between calls; each `stream()` sends a freshly built body.

<a id="known-limitations"></a>
## Known Limitations

These are current constraints of the adapter, not a task backlog.

- **Images are inline base64 and user-only.** An `image` block becomes an `image_url` data URL inside the request — there is no upload, attachment reference, or request-byte budget — and an image on any role but `user` is `INVALID_REQUEST` instead of being dropped.
- **Tool calls are buffered.** They are yielded only after the last SSE chunk, because their arguments accumulate across fragments; a UI cannot show arguments streaming in.
- **One choice only.** `choices[0]` is read and `n` is never sent; extra choices would be ignored.
- **Finish reasons collapse.** Only `tool_calls` and `length` survive; every other value, including vendor-specific ones such as a content filter, becomes `stop`.
- **Reasoning maps in both directions.** Response `reasoning_content` is accumulated into `done.reasoning`, and assistant reasoning blocks are sent back as `reasoning_content`, so thinking mode can continue from the previous turn.
- **The descriptor declares no model facts.** `deepseekDescriptor` has no catalog and no `resolveModel` hook, so `prepareCall()` cannot validate a `reasoningEffort` or cap `maxTokens`; the endpoint's discovered list is display metadata only.
- **The cache is not a whitelist.** A model absent from the discovered catalog is still forwarded unchanged, and `resolveModel()` returns `undefined` for it.
- **Discovery does not feed the call face.** `probeDeepSeekModelsFromConfig()` returns what the endpoint reports and the registry caches it, but there is no hook that turns it into call-time capabilities; an adapter that wants that adds a `resolveModel` hook of its own.
- **The catalog is empty until refreshed.** Mounting adds nothing; an endpoint that reports no list leaves the catalog empty, and `configure()` empties it again.
- **Model discovery times out after 10s by default.** `probeDeepSeekModelsFromConfig()` passes an `AbortSignal.timeout` of 10 000 ms to the `/models` request; `timeoutMs` overrides it. A timeout is `PROVIDER_ERROR`, while an external abort stays an `AbortError`. Streaming chat calls still have no deadline.
- **The builder trusts its input.** `createDeepSeekProviderFromConfig()` assumes the registry already validated `config`; calling it with a malformed `baseURL` passes it through unchanged.
- **SSE `event:` fields are ignored.** Only `data:` payloads are read, and a multi-line data field is joined with newlines; a payload that is not valid JSON fails the stream.
- **Stable codes, fixed messages.** `LlmProviderError.code` is one of the six `LlmFailureCode` values; the message text is for humans and may change between releases.
- **No retry, timeout, or backoff on chat calls.** One `fetch` per call, and a streaming connection that never answers hangs until the caller aborts; only model discovery has the 10-second deadline above.
- **No non-streaming path.** `stream: true` and `stream_options` are always sent.
- **HTTP detail is truncated.** The first 500 characters of an error body are kept, and the rest is dropped.
- **`usage` may be absent.** The adapter requests `include_usage`, but a provider that still omits it yields a `done` event with no `usage`.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate; `DeepSeekProvider`, `createDeepSeekProvider`, `deepseekDescriptor`, `createDeepSeekProviderFromConfig`, and `DeepSeekOptions` carry JSDoc.
- `npm test` — node:test contracts under `packages/**/tests/*.spec.ts`; this package's twenty-one inject `fetch`, so no test needs a key or a network. The descriptor and config-construction tests save and restore `process.env` around every override.
- `package.json` exports only `.` → `src/index.ts`. It declares `cordis` as a peer dependency although `src/index.ts` imports nothing from it: the adapter is a provider value, not a Cordis service, and the dependency is there for the package layout rather than for this code.
- The tests build SSE responses from `data: <json>\n\n` strings; adding a contract usually means adding one scripted chunk sequence, and failures are asserted through `expectFailure()` so the code, not the message, is the contract.

The adapter is where protocol truth lives. When DeepSeek's wire format changes, this is the only file that should change — and the registry above it should keep seeing `text-delta`, `tool-call`, and `done`.

</details>
