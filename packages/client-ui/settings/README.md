---
description: "Settings overlay for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-settings

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-settings` holds `SettingsModal`: general, appearance, model catalog, Agent modes, a session token budget pane, permissions, shortcuts and data tabs in a portal dialog. It exports a lazy `SettingsModal` and the `settings` overlay row.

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
import { SettingsModal, manifest } from '@new-harness/client-ui-settings'

// manifest = { id: 'settings', slot: 'overlay', title: '设置', component: SettingsModal }
```

## Understand the implementation

The host keeps the open condition (`settingsOpen`); the row only picks what renders when it is true. The modal portals into `document.body`, so its DOM position does not depend on where the row sits.

The budget pane (`BudgetSection` + `BudgetPanel`) reads the active session through `readSessionBudget()` (`GET /api/session`) and writes through `writeSessionBudget()` (`POST /api/session/budget`, `null` clears). It shows the configured `maxTotalTokens` / `maxInputTokens` / `maxOutputTokens`, the accumulated usage, the remaining amount (negative remaining is shown as “已超出”), and an over-limit warning that the next turn will be rejected. The numbers are formatted with `formatTokens()`; the empty/unset state says so explicitly. Loading, saving, clearing and session switching go through the pure `budgetReducer` in `budget-view.ts`: a failed request keeps the last successful view and only adds an error, a successful save replaces the view, and `loading` keeps the old view so switching sessions does not flash an empty state. The form validates locally with `parseBudgetDraft()` (positive integer total; optional positive per-side limits) before the request; server errors are shown in place.

The modes tab (`ModesPanel` + `ModeEditor`, state in `mode-view.ts`) edits the Agent mode contract, not a graph. The list comes from `listModes()`; opening a row calls `readMode(id)` and parses the file text with `@new-harness/client-ui-core/mode-draft`. The editor covers the eight capability types (`未声明` / `可选` / `必需` → no key, `{ required: false }`, `{ required: true }`), `single` / `tool-loop` / `sequence` (with ordered phases), the `planning` policy and the prompt. There are no node, edge, skeleton or graph controls. Saving runs the local structural check first (`analyzeModeDraft()`), then `POST /api/modes/validate` (the authoritative check), then `POST /api/modes` with `{ id, content }`. Built-in modes are read-only: they can be validated and “另存副本” into a new custom draft, but not saved or deleted. The pure `modePanelReducer` handles list/detail/draft/dirty/busy state, so the panel has no request logic in JSX.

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

- The budget pane follows the active session only; other sessions are not shown. Usage refreshes when the pane opens, when the active session changes, or when the user presses 刷新 — there is no live push while a turn is running, and the next turn after an over-limit state is rejected by the harness (the pane cannot pre-empt it).
- Reads and writes settings through the store; no server-side settings route yet.
- The mode editor validates structure only; whether a capability is actually mounted, and whether a file's `id` matches its file name, is decided by the server. The local check mirrors the rules for fast feedback, not as a second source of truth.
- Built-in modes cannot be edited or deleted; “另存副本” only proposes a new id and leaves the save to the normal validate → save path.

## Dev Note

Moved verbatim from `apps/client/src/shell/overlays/SettingsModal.tsx`; import paths changed and the lazy entry lives in `src/index.ts` now. The modes pane is split into `mode-view.ts` (pure reducer), `ModeEditor.tsx` (controlled fields) and `ModesPanel.tsx` (requests and toasts); keep request flow out of the editor component. `mode-draft.ts` in client-ui-core owns the file format.
