---
description: "Shared UI state, types, formatting, platform helpers, highlighting, session/run adapters and empty-state suggestions for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-core

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-core` holds the plumbing every UI package shares: the zustand store (`useUIStore`), the wire types, formatting helpers, platform shortcut labels, highlight.js registration, the session/run adapters, the Agent mode contract API and editor model, and the empty-state suggestion cards (`suggestions` in `./suggestions`). It renders nothing.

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
import { useUIStore } from '@new-harness/client-ui-core/store'
import { cn, relativeTime } from '@new-harness/client-ui-core/format'
import { modKey } from '@new-harness/client-ui-core/platform'

const theme = useUIStore((state) => state.theme)
```

Subpaths: `./store`, `./types`, `./format`, `./platform`, `./highlight`, `./harness-session`, `./harness-runtime`, `./mode-draft`, `./attachments`, `./suggestions`; `.` re-exports all of them. `./suggestions` holds only the empty-state suggestion cards; it carries no sample projects, sessions, notifications or files.

## Understand the implementation

The store owns all client state and talks to the host through `harness-runtime` / `harness-session`, which are pure adapters over `fetch` and SSE data. Fact data always comes from the host, never from local fallbacks: projects from `/api/status`, the session list from `/api/sessions`, jobs from `/api/jobs`, and the file tree from `/api/tree`; notifications accrue only from real run events in this tab. `./suggestions` keeps empty-state suggestion copy only. Types mirror the HTTP wire format, so a server payload change must be mirrored here first. `attachments` holds the pure composer-blocks/history-blocks helpers; `harness-runtime` uploads image files to `POST /api/attachments` and turns content-addressed refs into cached blob URLs for `<img>` tags (Bearer headers cannot ride on an image request).

**Session directory.** Once the workspace is known, `connectHarness()` calls `refreshSessions()` to populate `useUIStore.sessions` from `GET /api/sessions`. Each refresh supersedes the preceding request and merges summaries by ID, preserving messages and run state for retained sessions. A failed refresh sets `sessionsError` and keeps the known rows. History loads on restoration or when `setActiveSession(id)` needs the messages. A 404 while opening removes the stale row. Other open errors stay on that row.

`deleteSession(id)` sends `{ sessionId }` to `POST /api/session/delete`. Only a matching `{ sessionId, deleted: true }` removes the row. A refusal such as HTTP 409 or a mismatched receipt rejects the call and leaves the row intact. `clearAllSessions()` uses `DELETE /api/sessions`. Both operations refresh the directory after success. When the selected ID disappears, the store clears the selection and composer. A refresh error is reported separately and cannot bring a deleted row back.

The session-level model selection also goes through `harness-runtime`: `selectHarnessModel(sessionId, { provider, model, reasoningEffort? })` first makes sure the session is open, then calls `POST /api/session/model`; the `selection` in `/api/models` and the `provider`/`model`/`reasoningEffort` on each `/api/sessions` row are the same selection. The store's `setModel()` / `setEffort()` patch locally first so the menu reacts immediately, then send the request; a failure rolls back and shows a toast. With no session yet (the hero page) they only remember a draft, and the store writes that draft as the session selection once the first message creates the session.

The provider configuration is edited through the same adapter: `readLlmConfig()` hits `GET /api/llm` and returns `{ schemaVersion: 1, home, default, selection?, providers, warnings }`, `writeLlmConfig({ provider, baseURL?, apiKey?, apiKeyEnv? })` sends a single-provider delta to `PUT /api/llm` and returns the snapshot the host produced after saving. Omitted fields stay unchanged and `null` clears a field; the host rejects empty strings and a body that sets both `apiKey` and `apiKeyEnv`. `LlmProviderConfig.apiKeyMasked` is the only key shape that reaches the browser — there is no plaintext field in the wire type.


Agent modes are read and edited through the same runtime adapter. `listModes()` hits `GET /api/modes` (`{ modes: [{ id, description?, builtin }] }`; every row must carry `builtin`, otherwise the call fails instead of guessing from known built-in ids), `readMode(id)` hits `GET /api/modes/:id` (`{ mode, builtin, content }`, where `content` is the file text; a missing `content` or `builtin` fails instead of synthesizing the file), `validateMode(id, content)` posts `{ id, content }` to `/api/modes/validate`, `saveMode(id, content)` posts the same body to `/api/modes`, and `deleteMode(id)` calls `DELETE /api/modes/:id`. `ModeSummary` / `ModeDetail` / `ModeValidation` mirror that wire format; a session's `mode` id is read from `/api/sessions` and `createHarnessSession(workspaceId, title, mode)` sends `{ mode }` to `POST /api/session`. `./mode-draft` turns the server's `mode` contract into an editable draft (`draftFromContract`: eight capability demands, `single` / `tool-loop` / `sequence` phases, prompt) and serializes it back to file text; it does not parse the file protocol and only checks input shape locally (id required/kebab-case, description not whitespace-only, a sequence has at least one phase, phase ids present) — cross-field capability/organization semantics belong to server validation. The store keeps the mode list for the new-session picker (`modes`, `refreshModes()`, with `modesLoaded` / `modesError`) and a `draftMode` for the hero page; there are no nodes, edges or topology graphs anywhere in this contract.

Plugins and durable tasks are projected here too. `listPlugins()` (`GET /api/plugins`) returns `PluginRow`; `permissions` appears only when the backend reported a `tools` array (a declaration, not a security boundary). `installPlugin(path)` / `removePlugin(name)` / `reloadPlugin(name)` / `setPluginEnabled(name, enabled)` post to `POST /api/plugins/<action>` and let non-2xx errors carry the server message through. Durable tasks use `listTasks()` (`GET /api/tasks`, `{ schemaVersion, available, tasks }`; `available: false` means the harness has no task store and the UI must show that fact) and `startTask(id)` / `retryTask(id)` / `cancelTask(id)` (`POST /api/tasks/<id>/<action>`, 404/409 surfaced verbatim). A payload that is not an array, or a row missing required fields, fails instead of silently becoming an empty list.

**Record views.** `readRecordView(sessionId, name, signal?)` uses Studio authentication to read a plugin view for the specified session. The plugin defines the response.

**Session usage and budget.** `readUsage(sessionId, signal?)` reads model totals and costs from `GET /api/usage`. `readSessionBudget(sessionId, signal?)` reads the budget and cumulative usage from `GET /api/session`. `writeSessionBudget(sessionId, budget)` calls `POST /api/session/budget` with `{ budget }`. Supply `maxTotalTokens` with optional `maxInputTokens` and `maxOutputTokens`, or pass `null` to clear the budget. The host enforces the limits.

All three calls require an open session ID in `x-session-id`. An empty ID, an unopened session (HTTP 404), or a different `sessionId` in the response fails the call. Separately, `readHarnessServiceStatus()` exposes the optional `budget` and `usage` fields reported by `/api/status`.

Background jobs go through three `harness-runtime` functions: `listHarnessJobs()` (`GET /api/jobs`, returning live rows plus history folded from the record, with history rows marked `live: false`), `readHarnessJobOutput()` (`GET /api/jobs/<id>/output?offset=`, human observation that never consumes the model cursor) and `killHarnessJob()` (`POST /api/jobs/<id>/kill`). The store's `refreshJobs()` stores the result in `jobs` and tracks `jobsError` / `jobsLoaded`; `killJob()` and `readJobOutput()` only run on user action. Job state has no sample data and no local optimistic updates — the page shows exactly what the host returned.

Execution traces go through `readHarnessTrace(sessionId?, signal?)` (`GET /api/trace?sessionId=`, defaulting to the current session): it returns `{ schemaVersion: 1, sessionId, trace }` with the same turn/step/model/tool shape as the server's `@new-harness/session-trace`, hand-copied on the client so no Node dependency enters the browser bundle. The Inspector's “trace” tab renders only this payload and never recomputes durations itself.

Session control goes through `queueHarnessMessage()` (`POST /api/session/queue`, returning `{ id, content, at }`), `listHarnessQueue()`, `removeHarnessQueued()`, `steerHarnessMessage()` (`POST /api/session/steer`; a 409 from the host when no turn is running surfaces as an error) and `forkHarnessSession()` (`POST /api/session/fork`, `atSeq` inclusive). While a session is running, the store's `sendMessage()` no longer refuses: plain text queues through the API and reports "queued", `/steer <text>` injects and reports success, and the composer is cleared after the call (queueing sends text only; attachments are cleared with a notice). The queue lives in host memory and the store keeps no mirror of it — a page reload re-reads `/api/session/queue`.

## Further Exploration

- [`studio` surfaces registry](../../../apps/studio/src/surfaces/registry.ts) — where built-in surfaces are registered.
- [`studio` surface stack](../../../apps/studio/src/runtime/surfaces.tsx) — where a summoned surface is rendered.
- [`@new-harness/client-ui-core`](../core/README.md) — shared state and types.

## Model Experience

### What the model sees

Nothing. This package renders browser UI only; no text reaches the model context.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations

- No React components: this package is state, types and pure helpers only.
- Types are hand-written to match the wire format; nothing generates them from the server.
- Only browser-owned preferences are persisted in `localStorage` (`harness.workspace.v1`: theme, accent, density, motion, preferences, `activeSessionId`). Projects, the session list, notifications and the file tree are not persisted; they come from the host on load.
- `ModelInfo` carries presentation fields only, not a model's `reasoningEfforts` metadata; the effort options are the fixed three levels in `Composer`.
- The job list polls `/api/jobs` (the tasks page every 2 s); there is no push channel. `jobsLoaded` is only true after a successful fetch, and a failure keeps `jobsError` and shows it on the page.
- Queueing and steering are API calls only: a queued turn has no SSE stream of its own, so the page sees it on the next history refresh; the queue lives in host memory and the store keeps no cache of it.
- The mode contract has no topology editor and stores no node/edge structure; `organization` is execution semantics only. `./mode-draft` does not parse mode files and does not import `@new-harness/mode`: the server's `mode` contract is the only draft source, local checks are shape-only, and cross-field semantics are decided by `/api/modes/validate`.
- Every list request separates "never loaded" from "loaded empty": sessions have `sessionsLoaded` / `sessionsError`, modes `modesLoaded` / `modesError`, models `modelsLoaded` / `modelsError`, the file tree `filesLoaded` / `filesError`, jobs `jobsLoaded` / `jobsError`. A failure never masquerades as an empty list.
- `Project` projects only what the host actually reported: `branch` / `description` are optional and omitted when absent (the status bar skips an empty branch segment). `Session.createdAt` is likewise optional and is not back-filled from `updatedAt`.

## Dev Note

This package keeps only state, wire types and pure helpers; the React components live in the UI packages that consume it. `./suggestions` now carries empty-state suggestion copy only; every other dataset is read from the host API, and there is no local sample data to fall back on. Keep new static copy minimal and clearly non-factual for the same reason. `./mode-draft` owns draft ↔ mode-file serialization and shape checks, with the draft built from the server `mode` contract; the settings editor must not grow a second parser or copy the server's cross-field validation into the client.
