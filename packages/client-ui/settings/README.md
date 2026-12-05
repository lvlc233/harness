---
description: "Settings overlay for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-settings

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-settings` holds `SettingsModal`: general, appearance, model catalog, composition modes, a session token budget pane, permissions, shortcuts and data tabs in a portal dialog. The modes tab is a structured editor: node cards (think/react/gate/stop, routes, next, provider/model, tools, maxSteps) with an SVG graph preview, plus a source view that shares one serialized text. It exports a lazy `SettingsModal`, the `settings` overlay row, and a `ModeEditor` component.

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

The composition-modes pane uses the exported `ModeEditor` (also reachable as `@new-harness/client-ui-settings/mode-editor`) with a draft and analysis from `@new-harness/client-ui-core/mode-editor`:

```text
import { ModeEditor } from '@new-harness/client-ui-settings'
import { analyzeModeDraft, parseModeDraft, serializeModeDraft } from '@new-harness/client-ui-core/mode-editor'

const draft = parseModeDraft('my-mode', file.content)
const analysis = analyzeModeDraft(draft)
// <ModeEditor draft={draft} analysis={analysis} onChange={(next) => save(serializeModeDraft(next))} />
```

## Understand the implementation

The host keeps the open condition (`settingsOpen`); the row only picks what renders when it is true. The modal portals into `document.body`, so its DOM position does not depend on where the row sits.

The composition-modes tab keeps three representations consistent: the editable `ModeDraft`, the serialized file text sent to `/api/modes/validate` and `/api/modes`, and the graph derived from the same draft. Parsing and serialization live in `@new-harness/client-ui-core/mode-editor` (a pure module over the YAML front matter; the file format is the preset format), and the reducer helpers there implement add/remove/move/kind-switch/routes/tools. `ModeEditor` renders the controls and graph; `ModesSection` owns the async lifecycle (open, validate, save, delete, save-copy), toggles structured/source, and falls back to the source view when a file cannot be structurally parsed. Saving is always two calls: validate first, save only on success; a local analysis pass blocks obvious errors (duplicate ids, unknown targets, backward jumps, unreachable nodes) before the request and the server stays authoritative. Built-in modes are read-only and can only be saved under a new name.

The budget pane (`BudgetSection` + `BudgetPanel`) reads the active session through `readSessionBudget()` (`GET /api/session`) and writes through `writeSessionBudget()` (`POST /api/session/budget`, `null` clears). It shows the configured `maxTotalTokens` / `maxInputTokens` / `maxOutputTokens`, the accumulated usage, the remaining amount (negative remaining is shown as “已超出”), and an over-limit warning that the next turn will be rejected. The numbers are formatted with `formatTokens()`; the empty/unset state says so explicitly. Loading, saving, clearing and session switching go through the pure `budgetReducer` in `budget-view.ts`: a failed request keeps the last successful view and only adds an error, a successful save replaces the view, and `loading` keeps the old view so switching sessions does not flash an empty state. The form validates locally with `parseBudgetDraft()` (positive integer total; optional positive per-side limits) before the request; server errors are shown in place.

The graph is a plain SVG: nodes are laid out in array order, `next`/fallthrough edges are solid, `routes` edges are dashed and labelled with the decision, and edges with unknown targets or backward jumps are red; unreachable nodes get a dashed border. A text summary under the graph restates the order, edge count, unreachable nodes and bad-edge count for screen readers.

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

- The client-side analysis mirrors the preset rules but is not authoritative: the server parser still runs on validate/save and its message is shown. Newer server rules would require a matching client update.
- Modes are edited one file at a time; there is no undo, drag-and-drop reorder, or multi-file diff. Reordering uses the up/down buttons. A file whose skeleton is structurally invalid falls back to the source view (the structured model cannot represent it).
- The budget pane follows the active session only; other sessions are not shown. Usage refreshes when the pane opens, when the active session changes, or when the user presses 刷新 — there is no live push while a turn is running, and the next turn after an over-limit state is rejected by the harness (the pane cannot pre-empt it).
- Reads and writes settings through the store; no server-side settings route yet.

## Dev Note

Moved verbatim from `apps/client/src/shell/overlays/SettingsModal.tsx`; import paths changed and the lazy entry lives in `src/index.ts` now.
