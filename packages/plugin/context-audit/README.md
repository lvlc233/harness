---
description: "Inspect request composition, billing and budgets for the selected Studio session."
kind: "package-reference"
---

# Context and usage

English | [中文](README.zh.md)

## Summary

Open “上下文与用量” in the Studio command center. Select a model request to see what occupied its input window. Expand “按模型计费与会话预算” for session usage, charges and limits. Selecting a different session also switches the Studio conversation.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

## Use this package

Install dependencies and build Studio at the repository root. Stop the target instance, run this command to install or update the plugin, then start Studio and the host built from the same source.

```sh
node --import tsx packages/plugin/context-audit/install.ts .harness
```

Pass the profile data directory. For a named profile use `.harness/profiles/<name>`. The installer uses the plugin platform for the host component, then copies the UI to `ui-plugins/context-audit` under that directory. The two steps run independently and either failure exits with an error.

Press Ctrl+K or ⌘K and search for “上下文与用量”. A budget requires a total token limit. Input and output limits are optional. Saving or clearing updates the selected session header. Switching sessions discards unsaved edits.

## Understand the implementation

Studio supplies the session directory and selection. The plugin uses one session ID for three reads.

| User question | Source |
| --- | --- |
| What went into this request? | The `context-audit` view derives composition and adjacent prefix changes from request headers and snapshots in the selected record. |
| How much did the session cost? | `GET /api/usage` prices reported model usage using the host price list. |
| How much remains? | `GET /api/session` supplies the budget and consumption. Studio's budget writer saves or clears limits. |

## Further Exploration

See [Studio](../../../apps/studio/README.md), the [host API](../../host/api/README.md) and the [event log](../../../docs/事件日志设计.md).

## Model Experience

The read-only `context_audit` tool inspects the current record. Use `view: "summary"` for a summary or `view: "step"` with a `stepId` such as `"3:6"` for one step. The plugin registers `plugin:context-audit` when the host enables presentation. Tool calls cannot change the budget.

## Known Limitations

Request composition and prefix reuse are estimates. Missing snapshots prevent adjacent comparisons. Missing prices produce an unknown amount or a labeled priced subtotal. The UI reports context, billing and budget failures separately.

## Dev Note

Run `node --import tsx --test packages/plugin/context-audit/tests/*.spec.ts` for projection and lifecycle tests. In Studio, switch between two sessions with different charges and verify budget edits affect only the selected one.
