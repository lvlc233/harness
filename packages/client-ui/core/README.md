---
description: "Shared UI state, types, formatting, platform helpers, highlighting, workbench definitions, session/run adapters and empty-state suggestions for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-core

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-core` holds the plumbing every UI package shares: the zustand store (`useUIStore`), the wire types, formatting helpers, platform shortcut labels, highlight.js registration, workbench definitions, the session/run adapters, the Agent mode contract API and editor model, and the empty-state suggestion cards (`suggestions` in `./seed`). It renders nothing.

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
import { useUIStore } from '@new-harness/client-ui-core/store'
import { cn, relativeTime } from '@new-harness/client-ui-core/format'
import { modKey } from '@new-harness/client-ui-core/platform'

const view = useUIStore((state) => state.view)
```

Subpaths: `./store`, `./types`, `./format`, `./platform`, `./highlight`, `./workbench`, `./harness-session`, `./harness-runtime`, `./mode-draft`, `./attachments`, `./seed`; `.` re-exports all of them. `./seed` holds only the empty-state suggestion cards; it carries no sample projects, sessions, notifications or files.

## Understand the implementation

The store owns all client state and talks to the host through `harness-runtime` / `harness-session`, which are pure adapters over `fetch` and SSE data. Fact data always comes from the host, never from local seeds: projects from `/api/status`, the session list from `/api/sessions`, jobs from `/api/jobs`, and the file tree from `/api/tree`; notifications accrue only from real run events in this tab. `./seed` keeps empty-state suggestion copy only. Types mirror the HTTP wire format, so a server payload change must be mirrored here first. `attachments` holds the pure composer-blocks/history-blocks helpers; `harness-runtime` uploads image files to `POST /api/attachments` and turns content-addressed refs into cached blob URLs for `<img>` tags (Bearer headers cannot ride on an image request).

The session-level model selection also goes through `harness-runtime`: `selectHarnessModel(sessionId, { provider, model, reasoningEffort? })` first makes sure the session is open, then calls `POST /api/session/model`; the `selection` in `/api/models` and the `provider`/`model`/`reasoningEffort` on each `/api/sessions` row are the same selection. The store's `setModel()` / `setEffort()` patch locally first so the menu reacts immediately, then send the request; a failure rolls back and shows a toast. With no session yet (the hero page) they only remember a draft, and the store writes that draft as the session selection once the first message creates the session.

Planning has a client-side entry too: `setHarnessPlanning(sessionId, active)` calls `POST /api/session/plan`, and the `plan` on each `/api/sessions` row is read back as the session's `planning`. The store's `sendMessage()` recognises a `/plan` prefix (`planCommandOf()`) before handing anything to a run: `/plan` and `/plan off` only switch the state and produce no message, `/plan <message>` switches first and then sends the remaining text; with no session (the hero page) it only remembers `draftPlan` and writes it into the session header at creation. Plan review shares the SSE `approval` event with command approval; an event carrying `plan` reduces to a plan card (`toolKind === 'plan'`).

Agent modes are read and edited through the same runtime adapter. `listModes()` hits `GET /api/modes` (`{ modes: [{ id, description?, builtin }] }`), `readMode(id)` hits `GET /api/modes/:id` (`{ mode, builtin, content }`, where `content` is the file text), `validateMode(id, content)` posts `{ id, content }` to `/api/modes/validate`, `saveMode(id, content)` posts the same body to `/api/modes`, and `deleteMode(id)` calls `DELETE /api/modes/:id`. `ModeSummary` / `ModeDetail` / `ModeValidation` mirror that wire format; a session's `mode` id is read from `/api/sessions` and `createHarnessSession(workspaceId, title, mode)` sends `{ mode }` to `POST /api/session`. `./mode-draft` turns the file text into an editable draft (eight capability demands, `single` / `tool-loop` / `sequence` phases, `planning`, prompt), serializes it back, and runs only a local structural check before the server validate call — the server stays authoritative. The store keeps the mode list for the new-session picker (`modes`, `refreshModes()`) and a `draftMode` for the hero page; there are no nodes, edges or topology graphs anywhere in this contract.

Session token budget is read-only in this package: `/api/status` may carry `budget` (`{ maxInputTokens?, maxOutputTokens?, maxTotalTokens? }`) and `usage` (`{ inputTokens, outputTokens, totalTokens }`) when the host session has a budget, and `readHarnessServiceStatus()` exposes them as optional fields on the connected `ServiceStatus`. The package only mirrors the wire type; set/clear and enforcement (`POST /api/session/budget`, `budget exceeded`) stay host-side. Payloads without a budget keep the old shape, so an older host simply carries neither field.

Background jobs go through three `harness-runtime` functions: `listHarnessJobs()` (`GET /api/jobs`, returning live rows plus history folded from the record, with history rows marked `live: false`), `readHarnessJobOutput()` (`GET /api/jobs/<id>/output?offset=`, human observation that never consumes the model cursor) and `killHarnessJob()` (`POST /api/jobs/<id>/kill`). The store's `refreshJobs()` stores the result in `jobs` and tracks `jobsError` / `jobsLoaded`; `killJob()` and `readJobOutput()` only run on user action. Job state has no seed data and no local optimistic updates — the page shows exactly what the host returned.

Execution traces go through `readHarnessTrace(sessionId?, signal?)` (`GET /api/trace?sessionId=`, defaulting to the current session): it returns `{ schemaVersion: 1, sessionId, trace }` with the same turn/step/model/tool shape as the server's `@new-harness/session-trace`, hand-copied on the client so no Node dependency enters the browser bundle. The Inspector's “trace” tab renders only this payload and never recomputes durations itself.

Session control goes through `queueHarnessMessage()` (`POST /api/session/queue`, returning `{ id, content, at }`), `listHarnessQueue()`, `removeHarnessQueued()`, `steerHarnessMessage()` (`POST /api/session/steer`; a 409 from the host when no turn is running surfaces as an error) and `forkHarnessSession()` (`POST /api/session/fork`, `atSeq` inclusive). While a session is running, the store's `sendMessage()` no longer refuses: plain text queues through the API and reports "queued", `/steer <text>` injects and reports success, and the composer is cleared after the call (queueing sends text only; attachments are cleared with a notice). The queue lives in host memory and the store keeps no mirror of it — a page reload re-reads `/api/session/queue`.

## Further Exploration

- [`apps/client` rows](../../../apps/client/src/ui/rows.ts) — how default rows are resolved and overridden.
- [`apps/client` App](../../../apps/client/src/app/App.tsx) — where the slots are rendered.
- [`@new-harness/client-ui-core`](../core/README.md) — shared state and types.

## Model Experience

### What the model sees

Nothing. This package renders browser UI only; no text reaches the model context.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- No React components: this package is state, types and pure helpers only.
- Types are hand-written to match the wire format; nothing generates them from the server.
- Only browser-owned preferences are persisted in `localStorage` (`harness.workspace.v1`: theme, accent, density, motion, preferences, `activeSessionId`), plus the selected workbench id (`harness.selected-workbench`). Projects, the session list, notifications and the file tree are not persisted; they come from the host on load.
- `ModelInfo` carries presentation fields only, not a model's `reasoningEfforts` metadata; the effort options are the fixed three levels in `Composer`.
- The `/plan` prefix match is plain text matching (lowercase, start of line); anything other than `off` becomes the message body, and there is no slash-command argument parser or completion.
- The plan review card only offers approve/reject; there is no "keep planning with feedback" input in v1 — the feedback field only exists on the CLI path.
- The job list polls `/api/jobs` (the tasks page every 2 s); there is no push channel. `jobsLoaded` is only true after a successful fetch, and a failure keeps `jobsError` and shows it on the page.
- Queueing and steering are API calls only: a queued turn has no SSE stream of its own, so the page sees it on the next history refresh; the queue lives in host memory and the store keeps no cache of it.
- The mode contract has no topology editor and stores no node/edge structure; `organization` is execution semantics only. `./mode-draft` understands the file protocol but deliberately does not import `@new-harness/mode`, so the validation rules are mirrored by hand and the server call is the authoritative check.

## Dev Note

This package keeps only state, wire types and pure helpers; the React components live in the UI packages that consume it. `./seed` now carries empty-state suggestion copy only; every other dataset is read from the host API, and there is no local sample data to fall back on. Keep new static copy minimal and clearly non-factual for the same reason. `./mode-draft` is the single place that knows the mode file format; the settings editor must not grow a second parser.
