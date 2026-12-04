---
description: "Terminal overlay for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-terminal

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-terminal` holds `TerminalPanel`: the bottom overlay. It currently renders a "terminal not wired" empty state — there is no shell channel — and exports a lazy `TerminalPanel` plus the `terminal` overlay row.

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
import { TerminalPanel, manifest } from '@new-harness/client-ui-terminal'

// manifest = { id: 'terminal', slot: 'overlay', title: '终端', component: TerminalPanel }
```

## Understand the implementation

The host keeps the workbench condition (`bottom === 'terminal'`) and the open flag (`terminalOpen`). Disabling the `terminal` row in `ui.rows.json` is the documented way to remove the panel without touching the host.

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

- **No shell channel.** The panel does not run commands and has no store connection; it renders the "terminal not wired" empty state (`不运行命令` in the header).
- Keyboard toggles are host logic and stay active even when the row is disabled.

## Dev Note

Moved verbatim from `apps/client/src/shell/overlays/TerminalPanel.tsx`; import paths changed and the lazy entry lives in `src/index.ts` now.
