---
description: "MCP, skill, hook and automation extensions view for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-extensions

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-extensions` holds `ExtensionsView`: MCP servers, skills, hooks and automations, with the add-MCP and MCP-log dialogs. It exports a lazy `ExtensionsView` and the `extensions` stage row.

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
import { ExtensionsView, manifest } from '@new-harness/client-ui-extensions'

// manifest = { id: 'extensions', slot: 'stage', title: '扩展', component: ExtensionsView }
```

## Understand the implementation

The view combines four sections in one scroll container and opens `AddMcpModal` / `McpLogModal` from the kit. All data reads go through the store; nothing is fetched here.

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

- MCP mutations are store actions; when the backend lacks a route the store reports the failure and the view shows it.
- One row covers all four extension kinds; there is no per-section row.

## Dev Note

Moved verbatim from `apps/client/src/features/extensions`; import paths changed and the lazy entry lives in `src/index.ts` now.
