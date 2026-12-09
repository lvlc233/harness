---
description: "HTTP API for a running harness: chat SSE, attachments, session and turn queries; no page, port, or composition."
kind: "package-reference"
---

# @new-harness/host-api

English | [中文](README.zh.md)

## Summary

`@new-harness/host-api` turns a `Harness` into a request handler for `/api/*`. It owns chat SSE, attachment upload, session/turn queries, agent-mode listing and editing, approval prompts, auth checks, and per-session turn concurrency. It does not own the port, the page, or how the harness was composed, so a Web host, desktop shell, or test server can reuse the same API.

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
import { createHarnessApi } from '@new-harness/host-api'
import { createServer } from 'node:http'

const api = createHarnessApi({ harness, cwd, authorize, requireLoopbackHost: true })
createServer((request, response) => { void api.handle(request, response) }).listen(4173)
```

`requireLoopbackHost: true` makes the handler accept only `Host` values naming the loopback (`127.0.0.1`, `localhost`, `[::1]`, port ignored); everything else is `403 host not allowed`. Turn it on for a token-free local deployment: it is what rejects DNS rebinding, where a page on `evil.com` rebinds the name to `127.0.0.1` and sends `Host: evil.com` with `Origin: http://evil.com` — a same-origin pair that the `Origin`/`Host` equality check alone cannot reject. For non-loopback binds, keep this off only when the handler is behind a required token.

Routes:

- `GET /api/session` → `{ sessionId, home, selection, plan, mode }` where `selection` is the session's current `{ provider, model, reasoningEffort? }`, `plan` is whether planning is active, and `mode` is the session's Agent mode id; when the session has a token budget, `budget` and `usage` (`{ inputTokens, outputTokens, totalTokens }`) are added;
- `POST /api/session` with `{ sessionId?, mode?, budget? }` switches or creates the session when `switchSession` is provided; `mode` is an Agent mode id and is only honoured when the session is created — a session that is already open with a different mode is rejected (`400`), because the core has no runtime `setMode`; an empty `mode` is `400`. A `budget` object is validated before the switch and, when given, applied to the new session through `Harness.setBudget()` (persisted in its header). The response is the host's switch result plus `budget`/`usage` when a budget was supplied;
- `GET /api/modes` → `{ modes: [{ id, description?, builtin }] }` when `listModes` is provided. The list row deliberately carries only the id, the description and whether a file overrides a builtin mode; capability, organization and policy data live in the detail route;
- `GET /api/modes/<id>` → `{ mode, builtin, content }` when `readMode` is provided: `mode` is the mode itself (`id`, optional `description`/`prompt`, `capabilities`, `organization`, optional `policies` — never a model, a tool name or a topology), `builtin` says whether a same-id file overrides a builtin mode, and `content` is the file text (the normalized text for a builtin mode with no file). An unknown id is `404`, and an unreadable file is `500`;
- `POST /api/modes/validate` with `{ id, content }` → `{ ok: true, mode }` when `validateMode` is provided; invalid text or a mismatched id is `400 { ok: false, error }` (the host validates, this package only routes);
- `POST /api/modes` with `{ id, content }` → `{ mode }` when `saveMode` is provided; `DELETE /api/modes/<id>` → `{ deleted }` when `deleteMode` is provided (a builtin mode with no file deletes nothing and reports `false`; a file overriding a builtin deletes that file, restoring the builtin);
- `POST /api/compact` (no body) → `{ outcome: 'applied', checkpointSeq, pruned, historyBeforeTokens, historyAfterTokens }` when a checkpoint was written, or `{ outcome: 'nothing', reason, pruned? }` when there was nothing to do (`nothing-to-compact`, `auto-disabled`, `no-route`, `no-safe-boundary`, `pruned-enough`, `suppressed`, `no-capacity`, or one of the stable compaction failure reasons). The manual entry is independent of the token threshold: it compacts below the trigger threshold and only reports `nothing-to-compact` when no safe span can be replaced. It runs `Harness.compactNow()` and only while the agent is idle: a turn already streaming (this process) or an agent in `running`/`stopping` is `409` with `{ outcome: 'busy', reason }` (`agent-not-idle`, `turn-open`, `compacting`, `changed`), and nothing is queued. A `CompactionError` maps to `400` with `{ error, code }` for configuration/input problems (`CONFIG_INVALID`, `CAPACITY_TOO_SMALL`, `NO_CAPACITY`, `SUMMARY_INPUT_OVER_BUDGET`), `409` for `CANCELLED`, `500` for `FLUSH_FAILED`/`PRUNE_WRITE_FAILED`, and `502` for summary-model failures. A session that is not open is `404`. The `error` text is the service's stable message; the provider's raw text never reaches this route;
- `POST /api/session/budget` with `{ budget: { maxTotalTokens, maxInputTokens?, maxOutputTokens? } | null }` → `{ sessionId, budget?, usage }` sets or clears the session budget (`null` clears). Missing `budget`, an unknown field, a missing `maxTotalTokens` or a non-positive integer is `400`; a failed session-header write is `500`;
- `POST /api/session/model` with `{ provider, model, reasoningEffort? }` → `{ selection }` switches an existing session's model selection. A missing `provider`/`model` or an empty `reasoningEffort` is `400`; a session that is not open is `404`; a failed session-header write is `500`. Switching while a run is streaming is allowed: the switch applies from the next model request, and the request already streaming keeps the selection it started with;
- `POST /api/session/mode` with `{ mode, pin? }` → `{ sessionId, mode, pinnedMode? }` switches an existing session's agent mode when `switchMode` is provided. Asking for the mode the session already has does not rebuild the harness but still persists the pin, so `pinnedMode` is real in both cases; it is read back from the session header, exactly what `GET /api/session` reports. `pinnedMode` is present only while the header holds a pin, and `pin: false` (or omitted) does not clear an existing pin. A blank `mode` or a non-boolean `pin` is `400`, a session that is not open is `404`, a run already streaming is `409`, and a failed header write is `500`;
- `POST /api/session/pin` with `{ mode: string | null }` → `{ sessionId, pinnedMode? }` when `setSessionPin` is provided: it writes or clears the pin without switching mode. `null` clears; pinning a mode other than the session's current one is a mode switch and is refused with `400`. Both entries write and report the same header field, so they cannot disagree;
- `POST /api/session/plan` with `{ active: boolean }` → `{ sessionId, plan }` switches the session's planning. A non-boolean `active` is `400`, a session that is not open is `404`, and a failed header write is `500`. Switching while a run is streaming is allowed: it applies from the next request (the system prompt gains or loses the plan policy section; the tool catalog is unchanged);
- `GET /api/session/queue` → `{ sessionId, queue }` lists messages queued in this process that have not started; `POST /api/session/queue` with `{ message }` → `{ queued: { id, content, at } }` enqueues whether or not a turn is running, and queued messages run in order after the current turn; a blank message is `400`. `DELETE /api/session/queue/<id>` → `{ removed, id }` deletes a message that has not started, and is `404` once it has been dispatched or when it does not exist. The queue lives only in the host process: no header, no record entry, gone after a restart;
- `POST /api/session/steer` with `{ message }` → `{ injected: true, sessionId }` injects the message into the **running** turn's next step without opening a new turn; a blank message is `400`, and no running turn is `409` (the error points at the queue);
- `POST /api/session/fork` with `{ sessionId, atSeq? }` → `{ sessionId, forkedFrom, atSeq? }` copies the source session's event prefix into a new session. `atSeq` is inclusive and may point inside an open turn; without it the copy ends at the nearest turn boundary. A malformed `sessionId` / `atSeq` is `400`, a missing source `404`, and a host without fork support `501`; the route only creates the child and does not switch to it;
- `GET /api/jobs` → `{ schemaVersion, available, jobs }`: background jobs visible to this session (its own plus unowned ones), newest start first. Live rows come from `ctx.jobs` (`live: true`, with byte counts); jobs no longer in the process are folded from the session record's `job/start` / `job/end` (`live: false`). A row with a start but no end has status `unknown` — incomplete history, never inferred or replayed. `available: false` means the harness mounts no job registry;
- `GET /api/jobs/<id>/output?offset=` → retained output by absolute byte offset, **without consuming the model cursor**: `{ id, status, live, output, from, nextOffset, lostBytes, outputBytes }`. Historical jobs have no ring, so the response says `unavailable: true` with a reason (output lives only in memory); an unknown or invisible id is `404`, a non-integer/negative `offset` is `400`;
- `POST /api/jobs/<id>/kill` → `{ outcome: 'requested' | 'already-finished', job }`: stop a job on the user's behalf (reason `cancelled by the user`). An unknown or invisible id is `404`; a history-only row whose process is gone is `409`; `already-finished` means it had already settled. The owner fence is enforced by the registry through `x-session-id`, so another session's job is treated as missing;
- `GET /api/tasks` → `{ schemaVersion, available, tasks }`: the caller session's durable tasks (its own plus unowned), newest update first; `available: false` when this harness has no task library;
- `POST /api/tasks` with `{ title, instruction, kind? }` → `{ task }` in `pending`; a missing/non-string field is `400`, and a harness without `@new-harness/tasks` is `501`;
- `POST /api/tasks/<id>/start|retry|cancel` → `{ task }` after the transition. `start` needs a pending task, `retry` a failed/interrupted/cancelled one, `cancel` a pending/running one; an invalid transition is `409`, an unknown or invisible id `404`. These HTTP routes are explicit user actions and do not ask approval; the model tools `task_start` / `task_retry` do ask `ctx.approval`;
- `GET /api/turns` → `{ turns }` from session projection;
- `GET /api/health` → `{ ok: true }`;
- `POST /api/attachments` with `{ mediaType, data, name?, kind? }` → `{ ref }`; the body is base64. `kind: 'file'` (or an omitted `kind` with a non-image `mediaType`) goes through `ctx.attachments.putFile()` and stores a file reference with a required `name`; everything else goes through `put()` as an image. Attachment errors map to `400` (bad shape/base64), `413` (too large), `415` (unsupported media type), or `507` (store quota exceeded);
- `GET /api/attachments/<sha256>` → the stored bytes with the reference's `content-type` and `cache-control: immutable`. With `?mediaType=<type>&name=<file>` and a non-image type it reads the file through `readFile()`; with an image type or no `mediaType` it probes `has()` across the four allowed image media types and reads the first match. Invalid or missing ids are `404`; without a mounted attachment provider both attachment routes are `404`;
- `POST /api/chat` with `{ message }` or `{ blocks }` → `text/event-stream` with `delta`, `assistant-blocks`, `tool`, `tool-result`, `approval`, `error`, `done`; blocks are `{ type: 'text', text }` / `{ type: 'image', attachment }` / `{ type: 'file', attachment }`, take priority over `message`, are capped at 32 entries, and must contain non-empty text or at least one attachment. `assistant-blocks` carries the `blocks` of an `assistant/message` (reply images as references) and is emitted before that message's `tool` events, so the client can attach the pictures to the current assistant bubble; old clients ignore it;
- `POST /api/approval` with `{ id, allow }` → `{ resolved }` when a broker is provided. The same pending table serves command approvals and plan reviews: command prompts carry `command`/`cwd`, plan review prompts carry `kind: 'plan'` plus the plan text, and both use `allow: true` for allow/approve. The body is parsed as JSON (malformed → `400`); when the pending prompt is bound to a session, the request must carry that session through `x-session-id` (or `?sessionId=`). Ids are random UUIDs, not counters. Cross-site writes are rejected before this handler (see the threat-model note in the host README); the content-type is not checked here because the origin guard already covers browser form posts;
- `GET /api/status` → the host status payload when `status` is provided; a `plan` field, when present, is the current session's planning; when the active session has a token budget, the response also carries `budget` and `usage` (`{ inputTokens, outputTokens, totalTokens }`) — hosts without a budget keep the old shape; when the host fills `context`, the payload also describes the current context pressure as `{ estimatedInputTokens, contextWindow?, ratio?, partial }`: the estimated input total of the latest step, its denominator when the model capability declares a window, `estimatedInputTokens / contextWindow`, and whether the total misses images that were not estimated. `context` is a structural field only — this package declares the shape and never computes it, so a host that does not fill it keeps the old payload shape;
- `GET /api/subagents`, `POST /api/subagents/stop` → active child agents and stop;
- `GET /api/sessions` → `{ sessions }` when `listSessions` is provided; a row may carry `mode` (the session's Agent mode id). `GET /api/sessions/search?q=<text>&limit=<n>` → `{ query, limit?, results }` when `searchSessions` is provided: `q` is required and non-empty, `limit` must be a positive integer; search semantics and malformed-line reporting belong to `@new-harness/session-query`, invalid parameters are `400`;
- `GET /api/trace?sessionId=<id>` → `{ schemaVersion: 1, sessionId, trace }` when `trace` is provided: omitting `sessionId` uses the current session; an unknown session is `404`, a construction failure is `500` with an `error`, and an explicit empty `sessionId` is `400`; the turn/step/model/tool shape belongs to `@new-harness/session-trace`;
- `GET /api/plugins`, `POST /api/plugins/reload|enable|disable` → plugin status and lifecycle actions when callbacks are provided; each row carries optional `version`, `status` (loaded/failed/disabled/blocked), `error`, `description`, `dependencies`, `permissions` (`tools`/`services` declarations, not a security boundary), `contentHash` and `source` (`installed`/`dev`);
- `POST /api/plugins/install` with exactly one of `{ path }` (local install/upgrade transaction, `installPlugin`) or `{ spec }` (npm registry install, `installPluginSpec`) → `{ plugin }`; `POST /api/plugins/remove` with `{ name }` → `{ removed }` removes an installed package. A malformed body is `400`, and plugin-layer manifest/dependency/permission errors come back as a `400` with an `error` message;
- `GET /api/status` → the host status payload when `status` is provided;
- `GET /api/models` → the host model catalog when `models` is provided (the callback may return the payload or a promise; the route awaits it): `{ schemaVersion, default, primaryRoutes, selection?, providers?, llmWarnings? }`, where `selection` is the current session's model selection (unlike `default`, which is the configuration surface's default route), `providers` is `[{ id, label?, configured, error?, models: [{ id, label?, contextWindow?, maxOutputTokens?, reasoningEfforts?, inputModalities?, systemPromptUpdate? }], catalogError? }]` and `llmWarnings` is the profile's `llm.json` diagnostics (`Harness.llmWarnings`, `[]` when clean) — the host projects its LLM registry and config warnings into these shapes; omit `providers`/`llmWarnings` when the host exposes no such catalog. `models` is the last successfully discovered catalog (empty until a refresh succeeds), and `catalogError` is the last failed discovery on that provider, which leaves the previous `models` in place;
- `GET /api/llm` → `{ schemaVersion, home, default, selection?, providers, warnings }` when `readLlmConfig` is provided. Each provider row is `[{ id, label?, baseURL?, defaultBaseURL?, apiKeyEnv?, apiKeyEnvSet, apiKeyMasked?, configured, error?, catalogError?, models }]`: `baseURL` is the endpoint in effect, `apiKeyEnv` is an environment-variable *name*, `apiKeyEnvSet` says whether that variable currently holds a value, and `apiKeyMasked` appears only when the host stores a key on disk — it is a display mask, never the key. `warnings` are the host's `llm.json` parse diagnostics. The response never contains a key in any form other than the mask;
- `PUT /api/llm` with `{ provider, baseURL?, apiKey?, apiKeyEnv? }` → the same snapshot shape when `saveLlmConfig` is provided. The body is an incremental update of one provider: an omitted field keeps its current value, `null` clears it, and an empty string is rejected because it does not name a value to clear. `apiKey` and `apiKeyEnv` are mutually exclusive — sending both as non-null is `400 { error: "apiKey and apiKeyEnv are mutually exclusive; set exactly one" }` — because a credential has exactly one source. Validation and persistence belong to the host: it writes `<home>/llm.json`, applies the configuration, refreshes the catalog, and answers with the new snapshot, or throws `LlmConfigError` (400 for a request the caller can fix, 500 for a failed write) without touching the existing file. There is no `DELETE`: clearing goes through `PUT` with `null`;
- `GET /api/usage` → `{ schemaVersion, sessionId, calls, inputTokens, outputTokens, currency?, total?, models, unknownCalls, context? }` when `usage` is provided. A model with no price entry has no `total` and its calls are counted in `unknownCalls`; when the session has a recorded estimate, `context` has the same shape as `StatusPayload.context` and is omitted when the host does not fill it. Usage is reported per model only — the old per-composition-node rows were removed with the preset design;
- `GET /api/history` → `{ turns }` from the host `history` callback;
- `GET /api/tree?path=<dir>` → one directory level (`entries`, `truncated`) when `tree` is provided;
- `GET /api/file?path=<file>` → `{ text }` when `file` is provided.

`tree` and `file` receive the raw `path` query value; keeping it inside the workspace and rejecting non-files or oversized files is the host's job. Callback errors (including a rejected path) become `400 { error }`.

## Understand the implementation

The handler first enforces the host allowlist when `requireLoopbackHost` is set (`Host` must be a loopback name, otherwise `403 host not allowed`), then screens state-changing methods: a request whose `Origin`/`Sec-Fetch-Site` names another origin is rejected with 403, while a request carrying neither header (curl, SDK) passes — browsers always send at least one on cross-site writes. Then it checks `authorize` and returns 401; otherwise it routes by method and pathname. Requests may target an open session with `x-session-id` (or `?sessionId=`) when the host provides `harnessFor`; unknown ids return 404. A model switch calls `Harness.selectModel()` directly and a planning switch calls `Harness.setPlanning()`: a malformed body is 400, a persistence/header-write failure is 500, and `busySessions` does not block either because the whole point of a switch is "applies from the next request". Chat rejects concurrent turns on the same session with 409, subscribes to `loop/delta`, `record/append`, `agent/error`, and the approval broker, sends the prompt, awaits idle, unsubscribes, and emits `done`. `createApprovalBroker()` turns a pending `approve` callback into an SSE `approval` event; plan reviews use the same channel (`onPlanPrompt` pushes a `kind: 'plan'` prompt, and `resolve()` shares one pending table). A client response resolves it, a disconnect or turn end denies the rest. Job routes merge `harness.ctx.get('jobs')` with `harness.record.events()`: the live registry wins and history only fills in jobs that are no longer in the process; every read carries the caller session id, and the owner fence itself lives in the registry. Client disconnect cancels the turn. Attachments are read as a raw body and saved by the host's own `attach.ts` helper (`<cwd>/attachments/<name>`, a legacy file-upload path separate from message attachments). Message attachments go through the session's `ctx.attachments`: `POST /api/attachments` validates the JSON body and forwards it to `put()` or `putFile()`, while `GET /api/attachments/<sha256>` reads a file via `readFile()` when the query names a non-image `mediaType`, and otherwise probes `has()` across the four allowed image media types before `read()`. Turn queries project the current record with `@new-harness/session-projection`.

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

## Known Limitations

- **No session store.** `harnessFor` and `switchSession` are host callbacks; the API keeps no registry.
- **A mode is chosen when the session is created.** `POST /api/session { mode }` only works for a new session; a session that is already open with a different mode is rejected with `400` because the core has no runtime `setMode`. The API never claims to switch the mode of a live harness.
- **Mode storage belongs to the host.** `listModes`/`readMode`/`validateMode`/`saveMode`/`deleteMode` are callbacks: path rules (`<home>/modes/<id>.md`), validation and file I/O live in `@new-harness/mode` and the host that mounts it.
- **Model switching does not check availability.** `POST /api/session/model` validates the shape only; an unconfigured provider or a model outside the catalog is reported by `ctx.llm` on the next request, matching "catalog names are for presentation".
- **Single in-flight chat.** A second chat request gets 409 and the error text points at `POST /api/session/queue` and `POST /api/session/steer`; model and planning switches are not subject to this. The queue itself lives in harness memory and is lost when the web host restarts.
- **Plan review reuses the approval channel.** The broker's `askPlan()` pushes a `kind: 'plan'` prompt and the client still answers with `POST /api/approval { id, allow }`; without a broker the host offers no review and `exit_plan` fails closed at the harness layer. The response body has no feedback field (v1: rejection is rejection).
- **Job output lives only in the host process.** `/api/jobs` can list historical jobs (folded from the record), but `/output` returns `unavailable` for history rows; a restart cannot restore output. History statuses outside the known set stay `unknown` instead of guessing completion or failure.
- **No WebSocket or resumable stream.** Disconnect cancels; no resume cursor.
- **Budget enforcement belongs to the harness, not the API.** The routes only validate, persist and expose the budget; the loop accumulates usage and fails the turn. A session that is already over budget rejects the next chat with an SSE error, and the API never truncates or rewrites history. `usage` is recomputed by the harness from the record, so a provider that reports no usage cannot be budgeted.
- **The status payload's context field is a projection.** `StatusPayload.context` mirrors an estimate the host measured; the API neither computes the estimate nor decides when to show it, and a host that does not fill it serves the old status shape.
- **Auth is a callback.** Token semantics live in the host.
- **No CORS or TLS.** Deployment concerns are outside this package.
- **The models payload is structural.** `ModelsPayload.providers` mirrors the LLM registry's `LlmProviderInfo` subset and `ModelsPayload.llmWarnings` mirrors `Harness.llmWarnings` without importing the LLM package; the host owns the projection and keeps `default`/`primaryRoutes` consistent with its own route.

## Dev Note

The package exists so the Web app stops owning protocol code. The next client (desktop or SDK) can point at the same routes without copying `server.ts`.
