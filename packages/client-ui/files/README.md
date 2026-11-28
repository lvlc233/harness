---
description: "File and change browser view for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-files

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-files` holds `FilesView`, the directory tree plus file preview and change list. It exports a `lazy()` wrapper so the view keeps its own chunk, and the `files` stage row; the same row also renders embedded in the right panel when a workbench sets `side: 'files'`.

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
import { FilesView, manifest } from '@new-harness/client-ui-files'

// manifest = { id: 'files', slot: 'stage', title: '文件', component: FilesView }
// FilesView is a lazy component: render it inside <Suspense>.
// It takes { embedded?: boolean }; the host passes embedded when it fills the right panel.
```

## Understand the implementation

The lazy wrapper is the package entry, so the chunk split from the old `React.lazy(() => import(...))` in `App.tsx` survives unchanged. The host renders the row with `id="files"` twice: in the stage, and inside the `<aside className="inspector">` when the workbench side is `files`. Disabling the row removes both.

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

- The stage and the side panel are the same row; they cannot be overridden independently.
- Reads files through `@new-harness/client-ui-core/harness-runtime`, so it needs a connected harness or it shows the empty state.

## Dev Note

Moved verbatim from `apps/client/src/features/files`; import paths changed and the lazy entry moved from `App.tsx` into this package's `src/index.ts`.
