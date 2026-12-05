---
description: "Right-hand activity panel of the Harness workspace client: activity, trace, files, changes, context and subagents tabs"
kind: "package-reference"
---

# @new-harness/client-ui-inspector

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-inspector` holds `Inspector`, the right-hand panel with the activity, trace, files, changes, context and subagents tabs. It exports the `activity` row in the `inspector` slot. It also ships the standalone `AgentTree` view (and the pure `buildAgentTree()` behind it) for rendering `/api/subagents` as an expandable parent/child tree.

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
import { Inspector, manifest } from '@new-harness/client-ui-inspector'

// manifest = { id: 'inspector', slot: 'inspector', title: '活动面板', component: Inspector }
```

## Understand the implementation

The host still owns the open/closed condition (`inspectorOpen` and the workbench side setting); the row only says what to render when that condition holds. Tabs keep their own local state inside `Inspector`.

The “trace” tab calls `readHarnessTrace(session.id)` against `/api/trace` and renders the server's `turn → step → model/tool` tree: steps show phase/node/status/duration, models and tools show name/status/duration, and `attributes.error` appears as an error strip. Selecting any row shows the recorded facts underneath (seq, start/end, duration, phase/node, model/tool counts, callId and attributes). Logs without `step/start` leave phase/node empty instead of inventing defaults; `status: 'running'` spans show only their start time and never fabricate elapsed time. Loading, failure and empty traces are real states, failure has a retry button, and switching the active session aborts the old request and reloads. The pure logic lives in [`src/trace.ts`](src/trace.ts) and is covered by `packages/client-ui/inspector/tests/trace.spec.ts`.

`AgentTree` is deliberately independent of the inspector tabs and of the store: it takes the flat `/api/subagents` list (`{ childId, parentId, name, depth, preset? }`) and builds the tree with `buildAgentTree()`. Roots are nodes whose `parentId` is not in the list (top-level subagents point at the main agent, which is not listed), siblings sort by name then childId, and the rendered depth comes from the parent chain rather than the declared value. Structural anomalies are reported rather than dropped: duplicate `childId` keeps the first row, a self-parent or parent cycle is broken at the lexicographically smallest id and every member gets an issue, a missing parent becomes a root with an `orphan` issue, and a declared `depth` that disagrees with the parent chain produces a `depth-mismatch` issue while the derived depth is displayed. Only serious issues (cycle/duplicate/self-parent/depth-mismatch) open the “结构提示” block; orphan-only trees stay quiet so ordinary top-level subagents do not look like errors.

The view is a native `ul role="tree"` with one `li role="treeitem"` per node, a chevron button per branch (`aria-expanded`, labels “展开/折叠 <name>”), an optional selectable name button (`aria-pressed`), a preset chip, the derived depth and a truncated childId (the full id stays in `title`). The list scrolls horizontally on narrow panels. The empty state says “没有活跃子代理”.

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

- One panel per `inspector` slot; multiple inspector rows would render stacked.
- Tab ids are fixed to the existing views; there is no dynamic registration.
- The trace tab reads persisted `/api/trace` records only: running spans show just their start time, and old sessions without any `step/start` expose synthetic turn/step rows with phase/node left missing.
- `AgentTree` is a presentational list; it does not poll `/api/subagents`, select sessions or stop children. The caller owns loading, selection state and refresh cadence.

## Dev Note

Moved verbatim from `apps/client/src/features/inspector`; only import paths changed.
