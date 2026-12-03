---
description: "JSON-RPC 2.0 over stdio for createHarness: run/cancel/shutdown methods, event notifications, a stable error-code table, and one harness released on shutdown or EOF."
kind: "package-reference"
---

# @new-harness/sdk-rpc

English | [中文](README.zh.md)

## Summary

`@new-harness/sdk-rpc` is the process boundary for the harness: a JSON-RPC 2.0 server that speaks NDJSON over stdio, so an editor, a test runner or another process can drive one session without importing the SDK in-process. `createRpcServer({ input, output, harnessOptions })` mounts `@new-harness/base` once, sends a `ready` notification, then answers `run` (with `event` notifications), `cancel`, and `shutdown`. Protocol JSON is the only thing written to the output stream; diagnostics belong on stderr. One run at a time: a concurrent `run` gets `-32001` instead of queueing. Shutdown and stdin EOF both release the harness.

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
import { createRpcServer } from '@new-harness/sdk-rpc'

const server = await createRpcServer({
  input: process.stdin,
  output: process.stdout,
  harnessOptions: { home: '.harness', cwd: process.cwd() },
})
await server.closed        // resolves after the harness is disposed and the output is closed
```

CLI:

```sh
new-harness rpc --home .harness --cwd ./project
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"run","params":{"prompt":"hello"}}' | new-harness rpc --home .harness
```

Transport: NDJSON over stdio, one JSON-RPC 2.0 message per line, `\n`-terminated (`\r\n` accepted); a UTF-8 BOM at the start of a line is ignored. Only protocol messages go to stdout; warnings, profile diagnostics and errors go to stderr.

The server sends exactly one `ready` notification before it reads anything:

```json
{"jsonrpc":"2.0","method":"ready","params":{"sessionId":"session-...","home":".harness"}}
```

Methods:

| method | params | result | events before the result |
|---|---|---|---|
| `run` | `{ "prompt": string }` (non-empty) | `{ "content": string, "sessionId": string }`, or `{ "cancelled": true }` when cancelled | `event` notifications |
| `cancel` | `{}` | `{ "cancelled": boolean }` — whether a run was in flight | none |
| `shutdown` | `{}` | `{ "ok": true }`, then the output closes | none |

A message without `id` is a notification: it is executed but never answered. A JSON-RPC batch array is rejected (`-32600`); one line is one message.

`event` notifications carry one of these params:

| event | when |
|---|---|
| `{ "type": "delta", "text": string }` | the model streamed a text delta |
| `{ "type": "tool", "name": string }` | this step requested a tool (name only; arguments stay out of the protocol) |
| `{ "type": "tool-result", "content": string, "isError": boolean }` | the tool returned |
| `{ "type": "error", "message": string }` | the run failed; the response is then `-32000` |
| `{ "type": "done" }` | the run finished; the response carries the final `content` |

A successful `run` emits `done` right before its result. A cancelled one emits neither `done` nor `error`: it answers `{ "cancelled": true }`, and the next `run` proceeds normally.

Error codes are fixed; clients match numbers, not messages:

| code | meaning |
|---|---|
| `-32700` | the line was not valid JSON; the response `id` is `null` |
| `-32600` | not a JSON-RPC 2.0 request: non-object line, `jsonrpc` other than `"2.0"`, missing `method`, unusable `id` |
| `-32601` | unknown method |
| `-32602` | bad params (`run` without a non-empty `prompt`) |
| `-32000` | the run failed (model, tool or persistence error) |
| `-32001` | a run is already in progress |

Ordering is stable: `ready` first, then a run's `event` notifications in arrival order, then that run's response. Concurrent requests are answered on their own lines and never interleaved inside a JSON value.

Wait for the response of a `run` before sending `shutdown` or closing stdin: both abort an in-flight run and stop reading, so there is nothing left to answer with.

## Understand the implementation

`createRpcServer()` builds the harness through `createHarness()`, subscribes to `loop/delta`, `record/append` (assistant tool calls and `tool/result`) and `agent/error`, then starts a read pump over the input stream. The pump uses a `StringDecoder` so a multi-byte character split across chunks still parses, buffers until `\n`, and dispatches each line synchronously. Requests that must wait (`run`) are started in the background: that is what lets `cancel` be read while a turn is in flight. Every write is one `JSON.stringify` line; when a write fails or the output is closed the write is dropped instead of throwing into the pump.

`run` records `harness.record.seq`, sends the prompt, awaits `whenIdle()`, then takes the last `assistant/message.content` from the events after that seq — the same derivation `@new-harness/sdk` and `@new-harness/headless` use, so all three hosts agree on "final text". A rejection while a `cancel` is pending becomes `{ cancelled: true }`; any other rejection becomes an `error` event plus `-32000`. `agent/error` also feeds the `error` event, and the `errorNotified` flag keeps a failure from being reported twice.

`shutdown` and EOF converge on one idempotent `release()`: unsubscribe, stop the input, `harness.dispose()`, close the output. `closed` resolves after that and rejects if `dispose()` rejects. `runStdioRpc()` is the same server on `process.stdin`/`process.stdout`; it also routes `SIGINT`/`SIGTERM` through `dispose()`, so a killed client still releases the harness.

Approval is deny-by-default: the server always passes an `approve` to `createHarness`, using `harnessOptions.approve` when the caller gave one and a `false`-returning function otherwise. The CLI maps `--yes` onto an always-allow approver.

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md) — the composition behind every run.
- [`@new-harness/sdk`](../sdk/README.md) — the same client in-process.
- [`@new-harness/headless`](../../host/headless/README.md) — the same one-turn shape for scripts.
- [`@new-harness/cli`](../../../apps/cli/README.md) — the `rpc` command.

## Model Experience

### What the model sees

Exactly what any other host sends: the same system prompt, history and tools for that profile and session. The protocol is a transport, not a second agent.

### Token effect

Identical to `chat`/`sdk` for the same session and profile.

### KV Cache effect

Unchanged: the server holds one session and appends turns in order. Concatenating `delta` text is presentation, not a second request.

## Known Limitations and Deferred Work

- **One run at a time.** A second `run` while one is in flight is rejected with `-32001`; there is no queue.
- **No interactive approval.** `ask_user` is not registered, and shell commands are denied unless the caller supplies an approver (`--yes` in the CLI). There is no protocol method to answer an approval prompt.
- **Text only on the wire.** Text deltas, tool names and tool result text cross the boundary; assistant image blocks and tool content blocks are not forwarded.
- **No per-message size limit.** A line is read into memory whole, so a huge prompt is a huge line.
- **Shutdown is not graceful.** `shutdown` and EOF abort an in-flight run instead of finishing it; send them after the run response.
- **Early requests wait.** The input is only pumped after the harness is mounted, so a client that writes immediately waits for `ready` rather than failing.
- **No session reload.** Unlike the CLI REPL, changing `profile.json` does not rebuild the harness; restart the server.
- **No framing recovery.** A line lost inside a JSON string cannot be detected; the stream is line-oriented by contract.

## Dev Note

This package exists because the SDK was in-process only: an embedder living in another runtime needs a wire boundary, and inventing one per embedder is how hosts diverge. It reuses `base` for composition and the SDK's event vocabulary for notifications, and it keeps the error codes stable because clients match on numbers, not messages.
