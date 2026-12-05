---
description: "Conversation stage of the Harness workspace client: sessions, stream, composer and tool/approval/plan/artifact cards"
kind: "package-reference"
---

# @new-harness/client-ui-chat

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-chat` holds the default conversation stage: the session list, message stream, composer, and the tool, approval, question, plan and artifact cards. It exports `ChatView` (eagerly imported, as before) plus the `chat` stage row. The model and reasoning-effort controls next to the composer are enabled: a choice becomes the session-level model selection (`POST /api/session/model`) and applies from the next model request; the approval-policy control is still unbacked and stays hidden. The composer also recognises a `/plan` prefix: `/plan` and `/plan off` switch planning without sending anything to the model, and `/plan <message>` switches first and then sends the message. Agent modes are visible as a session id chip in the session list and the chat header; the new-session button opens a mode menu and the hero composer can pick a mode for the first message — nodes and phases are never shown because a mode has no topology.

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
import { ChatView, manifest } from '@new-harness/client-ui-chat'

// manifest = { id: 'chat', slot: 'stage', title: '对话', component: ChatView }
// ChatView takes no props; the host mounts it through the stage row.
```

## Understand the implementation

The host collects `manifest` into `DEFAULT_ROWS`, so the chat view is chosen by row id `chat` in the `stage` slot. The stage row is mounted without extra props; every component ignores properties it does not declare, so the same props can be handed to every stage row.

`Composer`'s model and effort buttons read the store's `session.model` / `session.effort` (with `draftModel` / `draftEffort` on the hero page) and call `setModel()` / `setEffort()`: with an active session they update locally and then call `POST /api/session/model`, rolling back and toasting on failure; on the hero page they only remember a draft that the store writes as the session selection once the first message creates the session. The menu footer says "applies from the next request". The approval-policy button container stays `display: none` because it has no backend contract.

Planning is a "command plus notice" at the composer layer: the store's `sendMessage()` recognises the `/plan` prefix before anything is sent, so `Composer` never hands the command to the model; while planning is active (the session's `planning` or the hero's `draftPlan`) a notice strip (`.composer-alert[data-plan]`) sits above the composer and explains how `/plan off` leaves it. `exit_plan` reviews reuse `ApprovalCard`: with `approval.toolKind === 'plan'` the card uses plan-review copy, the plan text occupies the former command area, and the buttons read "reject execution / approve and execute".

Mode selection stays at creation time: `ChatSessions`' new-session caret lists `store.modes` and calls `createSession(undefined, id)`, while the hero composer's mode pill edits `draftMode`; the store sends `{ mode }` on `POST /api/session` with the first message and stores the returned id on the session. An existing session's mode is display-only (`session.mode`), because the host has no runtime set-mode route; `ChatView` and the session row show the id, not nodes or phases.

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

- The view assumes the zustand store is already connected to a session; the host owns connection and workbench logic.
- There is no local demo-data fallback. When the host has no session or no data, the view shows a real empty state; the only static copy is the empty-state suggestion cards.
- The model/effort controls only switch the session-level selection; the approval policy is still unbacked and the button stays hidden. Effort is fixed to three levels (low/medium/high) and is not narrowed by a model's `reasoningEfforts` metadata.
- The plan review card can only approve or reject; a "keep planning with feedback" input does not exist yet. `/plan` recognition lives in the store; `Composer` only renders the status notice.

## Dev Note

Moved verbatim from `apps/client/src/features/chat`; only import paths changed, plus the new `src/index.ts` manifest. Internals stay untouched for visual parity.
