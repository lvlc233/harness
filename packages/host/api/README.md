---
description: "HTTP API for a running harness: chat SSE, attachments, session and turn queries; no page, port, or composition."
kind: "package-reference"
---

# @new-harness/host-api

English | [中文](README.zh.md)

## Summary

`@new-harness/host-api` turns a `Harness` into a request handler for `/api/*`. It owns chat SSE, attachment upload, session/turn queries, approval prompts, auth checks, and per-session turn concurrency. It does not own the port, the page, or how the harness was composed, so a Web host, desktop shell, or test server can reuse the same API.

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
import { createHarnessApi } from '@new-harness/host-api'
import { createServer } from 'node:http'

const api = createHarnessApi({ harness, cwd, authorize })
createServer((request, response) => { void api.handle(request, response) }).listen(4173)
```

Routes:

- `GET /api/session` → `{ sessionId, home }`;
- `GET /api/turns` → `{ turns }` from session projection;
- `GET /api/health` → `{ ok: true }`;
- `POST /api/attach?name=<file>` → `{ path, bytes }` (legacy raw-file upload);
- `POST /api/attachments` with `{ mediaType, data, name?, kind? }` → `{ ref }`; the body is base64. `kind: 'file'` (or an omitted `kind` with a non-image `mediaType`) goes through `ctx.attachments.putFile()` and stores a file reference with a required `name`; everything else goes through `put()` as an image. Attachment errors map to `400` (bad shape/base64), `413` (too large), `415` (unsupported media type), or `507` (store quota exceeded);
- `GET /api/attachments/<sha256>` → the stored bytes with the reference's `content-type` and `cache-control: immutable`. With `?mediaType=<type>&name=<file>` and a non-image type it reads the file through `readFile()`; with an image type or no `mediaType` it probes `has()` across the four allowed image media types and reads the first match. Invalid or missing ids are `404`; without a mounted attachment provider both attachment routes are `404`;
- `POST /api/chat` with `{ message }` or `{ blocks }` → `text/event-stream` with `delta`, `assistant-blocks`, `tool`, `tool-result`, `approval`, `error`, `done`; blocks are `{ type: 'text', text }` / `{ type: 'image', attachment }` / `{ type: 'file', attachment }`, take priority over `message`, are capped at 32 entries, and must contain non-empty text or at least one attachment. `assistant-blocks` carries the `blocks` of an `assistant/message` (reply images as references) and is emitted before that message's `tool` events, so the client can attach the pictures to the current assistant bubble; old clients ignore it;
- `POST /api/approval` with `{ id, allow }` → `{ resolved }` when a broker is provided;
- `GET/POST/DELETE /api/modes[/:name]` → list/read/save/delete modes when callbacks are provided;
- `GET /api/subagents`, `POST /api/subagents/stop` → active child agents and stop;
- `GET/POST /api/subagents/mode` → read/set the default child preset;
- `GET /api/plugins`, `POST /api/plugins/reload` → plugin status and reload when callbacks are provided;
- `GET /api/status` → the host status payload when `status` is provided;
- `GET /api/models` → the host model catalog when `models` is provided: `{ schemaVersion, default, primaryRoutes, providers?, llmWarnings? }`, where `providers` is `[{ id, label?, configured, error?, models: [{ id, label?, contextWindow?, maxOutputTokens?, reasoningEfforts?, inputModalities?, systemPromptUpdate? }] }]` and `llmWarnings` is the profile's `llm.json` diagnostics (`Harness.llmWarnings`, `[]` when clean) — the host projects its LLM registry and config warnings into these shapes; omit `providers`/`llmWarnings` when the host exposes no such catalog;
- `GET /api/history` → `{ turns }` from the host `history` callback;
- `GET /api/tree?path=<dir>` → one directory level (`entries`, `truncated`) when `tree` is provided;
- `GET /api/file?path=<file>` → `{ text }` when `file` is provided.

`tree` and `file` receive the raw `path` query value; keeping it inside the workspace and rejecting non-files or oversized files is the host's job. Callback errors (including a rejected path) become `400 { error }`.

## Understand the implementation

The handler checks `authorize` first and returns 401; otherwise it routes by method and pathname. Requests may target an open session with `x-session-id` (or `?sessionId=`) when the host provides `harnessFor`; unknown ids return 404. Chat rejects concurrent turns on the same session with 409, subscribes to `loop/delta`, `record/append`, `agent/error`, and the approval broker, sends the prompt, awaits idle, unsubscribes, and emits `done`. `createApprovalBroker()` turns a pending `approve` callback into an SSE `approval` event; a client response resolves it, a disconnect or turn end denies the rest. Client disconnect cancels the turn. Attachments are read as a raw body and saved by the host's own `attach.ts` helper (`<cwd>/attachments/<name>`, a legacy file-upload path separate from message attachments). Message attachments go through the session's `ctx.attachments`: `POST /api/attachments` validates the JSON body and forwards it to `put()` or `putFile()`, while `GET /api/attachments/<sha256>` reads a file via `readFile()` when the query names a non-image `mediaType`, and otherwise probes `has()` across the four allowed image media types before `read()`. Turn queries project the current record with `@new-harness/session-projection`.

## Further Exploration

- [`@new-harness/session-projection`](../../session/projection/README.md) — turn summaries.
- [`@new-harness/auth`](../../auth/auth/README.md) — Bearer token helper.
- [`apps/web`](../../../apps/web/README.md) — a client of this API.

## Model Experience

### What the model sees

Only the prompts sent through `POST /api/chat`; the API does not change prompt assembly.

### Token effect

One turn per request.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No session store.** `harnessFor` and `switchSession` are host callbacks; the API keeps no registry.
- **Single in-flight chat.** No queue; a second request gets 409.
- **No WebSocket or resumable stream.** Disconnect cancels; no resume cursor.
- **Auth is a callback.** Token semantics live in the host.
- **No CORS or TLS.** Deployment concerns are outside this package.
- **The models payload is structural.** `ModelsPayload.providers` mirrors the LLM registry's `LlmProviderInfo` subset and `ModelsPayload.llmWarnings` mirrors `Harness.llmWarnings` without importing the LLM package; the host owns the projection and keeps `default`/`primaryRoutes` consistent with its own route.

## Dev Note

The package exists so the Web app stops owning protocol code. The next client (desktop or SDK) can point at the same routes without copying `server.ts`.
