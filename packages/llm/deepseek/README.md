---
description: "The DeepSeek `LlmProvider`: `DeepSeekProvider` and `createDeepSeekProvider()` map a `ChatRequest` onto the OpenAI-compatible `/chat/completions` streaming endpoint and turn the SSE response back into `text-delta`, `tool-call`, and `done` events."
kind: "package-reference"
---

# @new-harness/llm-deepseek

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-deepseek` implements `@new-harness/llm`'s `LlmProvider` for DeepSeek's OpenAI-compatible `POST /chat/completions` streaming endpoint. `DeepSeekProvider` maps a `ChatRequest` onto the wire body, reads the SSE response, and yields `text-delta`, `tool-call`, and `done` events; `createDeepSeekProvider()` builds the same object as a function. The package is a protocol adapter only: it knows nothing about agents, records, loops, retries, rate limits, or routing, and it never registers itself. Compose it with `ctx.llm.register('deepseek', () => createDeepSeekProvider())`. The API key is read from `DEEPSEEK_API_KEY` unless an explicit key is passed.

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
  "stream": true,
  "stream_options": { "include_usage": true }
}
```

| Request side | Wire form |
|---|---|
| `messages` with role `system` or `user` | `{ role, content }`, unchanged |
| assistant message with tool calls | `{ role: 'assistant', content: null }` when the content is `''`, plus `tool_calls: [{ id, type: 'function', function: { name, arguments } }]` |
| assistant message without tool calls | `{ role: 'assistant', content }`, kept verbatim even when empty |
| `role: 'tool'` message | `{ role: 'tool', content, tool_call_id: toolCallId }` |
| `tools` | `[{ type: 'function', function: { name, description, parameters } }]`; the field is omitted when the list is empty |
| `maxTokens` / `temperature` | `max_tokens` / `temperature`; each field is omitted when unset |

### What comes back

```text
const provider = createDeepSeekProvider() // reads DEEPSEEK_API_KEY
for await (const event of provider.stream(request, controller.signal)) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  else if (event.type === 'tool-call') console.log(event.callId, event.name, event.arguments)
  else console.log(event.finishReason, event.usage)
}
```

- A `text-delta` is yielded for each non-empty `choices[0].delta.content` as soon as its chunk arrives.
- Tool-call fragments are keyed by `delta.index`; `id` and `function.name` arrive on the first fragment and `function.arguments` accumulates across fragments. Every assembled call is yielded after the SSE stream ends, in index order, before `done`.
- `finish_reason` maps `tool_calls` to `tool-calls`, `length` to `length`, and anything else to `stop`.
- `usage` is taken from the last chunk that carries a non-null `usage`; a missing `prompt_tokens` or `completion_tokens` counts as `0`.
- `data: [DONE]` ends the stream, and a chunk that is not valid JSON is skipped rather than fatal.

### Failures

Every failure is a plain `Error`; the `LlmError` codes are attached by `@new-harness/llm` when this provider is called through `ctx.llm`.

| Situation | Message |
|---|---|
| no key in the option and none in the environment | `deepseek api key is missing: set <env> or pass apiKey` |
| non-2xx response | `deepseek request failed: HTTP <status> <first 500 characters of the body>` |
| the response has no body stream | `deepseek response has no body` |
| the SSE stream ended without a finish reason | `deepseek stream ended without a finish reason` |

A `fetch` failure or an abort propagates unchanged; the adapter does not catch, wrap, or retry it.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

One class, one method, no registration. `DeepSeekProvider` holds four private values — key, key variable name, base URL, and the `fetch` implementation — and `stream()` is a straight translation in both directions: request objects into a wire body, SSE chunks into `StreamEvent`s. Everything vendor-shaped lives in this file, so `@new-harness/llm` stays provider-neutral and this package stays replaceable.

### Wire flow

```text
ChatRequest
  -> toWireMessage() per message, toWireTool() per tool, max_tokens/temperature when set
  -> POST {baseUrl}/chat/completions   (stream: true, stream_options.include_usage)
  -> sseData(): split on blank lines, strip \r, keep data: payloads, join multi-line data
  -> per chunk: usage, content delta, tool_calls deltas keyed by index, finish_reason
  -> buffered tool-call events, sorted by index
  -> done { finishReason, usage? }
```

The body is built once per call; nothing is cached between calls and no connection is held.

### SSE reading

`sseData()` reads the response body through a `TextDecoder` in streaming mode, keeps a buffer, normalizes `\r`, and cuts complete events on a blank line. Within an event it keeps only lines starting with `data:`, slices the five-character prefix, trims the rest, and joins a multi-line data field with newlines. The reader lock is released in a `finally`, so an abandoned or failed read does not leak the stream.

### Tool-call assembly

```text
chunk 1: index 0, id "call-1", name "read", arguments ""
chunk 2: index 0, arguments '{"path":'
chunk 3: index 0, arguments '"a.txt"}'
yield:   { type: 'tool-call', callId: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' }
```

The accumulator is a `Map` keyed by the wire index and starts at `call-<index>` so a fragment without an `id` still has a usable id. A fragment that carries `id` overwrites it; a fragment that carries a name overwrites the name; arguments always append. After the loop the calls are emitted in ascending index order, then `done`. A stream that never produced a finish reason throws instead of yielding a `done` without one.

### Invariants

- Exactly one `done` event, always last, and only when a finish reason was seen.
- Only `choices[0]` is read; `n` is never sent, so extra choices cannot exist on this path.
- Text deltas are forwarded one chunk at a time; the adapter never buffers the response text.
- Tool-call arguments are the exact concatenation of the fragments in arrival order.
- One `fetch` per `stream()`; no retry, no backoff, no connection reuse.
- `stream: true` and `stream_options.include_usage` are always in the body, so there is no non-streaming path here.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `DeepSeekProvider`, `createDeepSeekProvider`, wire message and tool mapping, the SSE reader, tool-call assembly |
| [`src/types.ts`](src/types.ts) | `DeepSeekOptions` |
| [`tests/deepseek.spec.ts`](tests/deepseek.spec.ts) | The nine contract tests, all with an injected `fetch` |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The adapter is one file; these are the places to read next.

- [`src/index.ts`](src/index.ts) — the whole translation, including the SSE reader and the tool-call accumulator.
- [`tests/deepseek.spec.ts`](tests/deepseek.spec.ts) — nine contracts; `scriptedFetch` and `data()` show how to script an SSE stream without a network.
- [`../../core/llm/src/index.ts`](../../core/llm/src/index.ts) — the registry this provider is called through, including the error normalization a caller actually sees.
- [DSH reference implementation](../../../../deepseek-harness/packages/llm/llm-deepseek/README.md) — the DeepSeek adapter in the reference implementation, for comparison.

-----

<a id="model-experience"></a>
## Model Experience

This package writes the request, so it decides what the model sees — within what the caller asked for.

### What the model sees

The messages array in caller order, mapped one-to-one: `system` and `user` messages unchanged, assistant messages with their `toolCalls` as OpenAI `tool_calls`, tool results as `tool` messages bound by `tool_call_id`. The tools declaration passes the caller's name, description, and JSON Schema `parameters` through unread. The model name comes from `route.model`, and `max_tokens` and `temperature` are sent only when the caller set them. The adapter adds no system prompt, no preamble, and no metadata, and it rewrites nothing beyond the null-content rule for an empty assistant message that carries tool calls.

### Token effect

Nothing is counted or truncated locally. The request carries `max_tokens` when the caller set it and no cap otherwise, so length is the provider's decision. `usage` is copied from the final chunk that carried it, with missing fields counted as `0`, and the adapter never estimates tokens or trims deltas.

### KV Cache effect

DeepSeek caches prompt prefixes server-side, and this adapter keeps that prefix stable: messages go out in caller order with no rewriting, no injected preamble, and no reordering of tools, so a caller that appends only at the end keeps the cached prefix. The adapter holds no cache state between calls; each `stream()` sends a freshly built body.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the adapter, not a task backlog.

- **Tool calls are buffered.** They are yielded only after the last SSE chunk, because their arguments accumulate across fragments; a UI cannot show arguments streaming in.
- **One choice only.** `choices[0]` is read and `n` is never sent; extra choices would be ignored.
- **Finish reasons collapse.** Only `tool_calls` and `length` survive; every other value, including vendor-specific ones such as a content filter, becomes `stop`.
- **No reasoning fields.** Reasoning or thinking content in a chunk is not mapped to any event.
- **SSE `event:` fields are ignored.** Only `data:` payloads are read, and a multi-line data field is joined with newlines.
- **Plain `Error`, no codes.** `LlmErrorCode` values reach the caller only through `@new-harness/llm`'s normalization.
- **No retry, timeout, or backoff.** One `fetch` per call; a connection that never answers hangs until the caller aborts.
- **No non-streaming path.** `stream: true` and `stream_options` are always sent.
- **HTTP detail is truncated.** The first 500 characters of an error body are kept, and the rest is dropped.
- **`usage` may be absent.** The adapter requests `include_usage`, but a provider that still omits it yields a `done` event with no `usage`.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate; `DeepSeekProvider`, `createDeepSeekProvider`, and `DeepSeekOptions` carry JSDoc.
- `npm test` — node:test contracts under `packages/**/tests/*.spec.ts`; this package's nine inject `fetch`, so no test needs a key or a network.
- `package.json` exports only `.` → `src/index.ts`. It declares `cordis` as a peer dependency although `src/index.ts` imports nothing from it: the adapter is a provider value, not a Cordis service, and the dependency is there for the package layout rather than for this code.
- The tests build SSE responses from `data: <json>\n\n` strings; adding a contract usually means adding one scripted chunk sequence.

The adapter is where protocol truth lives. When DeepSeek's wire format changes, this is the only file that should change — and the registry above it should keep seeing `text-delta`, `tool-call`, and `done`.

</details>
