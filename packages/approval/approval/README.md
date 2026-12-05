---
description: "Approval service definition (ctx.approval): decide whether a command may run, independent of the tool asking."
kind: "package-reference"
---

# @new-harness/approval

English | [中文](README.zh.md)

## Summary

`@new-harness/approval` declares `ctx.approval`. Consumers such as `run_command` and `job_start` ask the service `decide(request)`; providers own rules, interaction, and defaults. This moves approval out of per-tool callbacks into a replaceable service.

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
import { ApprovalService } from '@new-harness/approval'

class DenyAll extends ApprovalService {
  async decide() { return false }
}
```

Providers register as `ctx.approval`; tools use it when no explicit `approve` is passed.

## Understand the implementation

`ApprovalRequest` carries `kind` (currently `'command'`), `command`, `cwd`, and the requesting `tool`. `decide` returns a boolean promise. The service holds no state; sequencing (for example, serializing terminal prompts) stays in the consumer or provider.

## Further Exploration

- [`@new-harness/approval-policy`](../../policy/approval/README.md) — regex policy plus a provider.
- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md) — consumer of `ctx.approval`.
- [`@new-harness/jobs`](../../jobs/jobs/README.md) — consumer for `job_start`.

## Model Experience

### What the model sees

A normal `isError` tool result (`command rejected: ...`) when denied; otherwise no change.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Commands only.** No file-write or network approval kinds yet.
- **No priority chain.** The last registered provider wins; there is no multi-provider waterfall.
- **No audit log.** Decisions are not persisted.
- **No async user UI beyond the provider.**
- **Preset configures rules, not the provider.** A preset's `approval.allow` / `deny` feed the mounted provider, but a preset cannot replace the approval provider itself.

## Dev Note

Approval is a seam because policy belongs neither to the shell tool nor to the CLI. Keeping it a service lets a Web dialog, a preset, or a test provider answer the same question.
