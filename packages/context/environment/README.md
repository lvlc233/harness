---
description: "Environment hook for a stable system prompt and a fresh clock reading on each request."
kind: "package-reference"
---

# @new-harness/environment-context

English | [中文](README.zh.md)

## Summary

`@new-harness/environment-context` registers the `environment` hook. It adds the time zone, working directory and platform to the system prompt. The current time travels with the request in the `[Harness context]` message.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { mountEnvironmentContext } from '@new-harness/environment-context'

const off = mountEnvironmentContext(ctx, {
  cwd: process.cwd(),
  timeZone: 'Asia/Shanghai',
})
off()
```

`now()` can be injected for deterministic tests.

## Understand the implementation

The hook runs at `order: 50`. On each assembly, `environmentText(options)` returns `{ system, currentTime }`. The hook appends `system` as the `environment` section and contributes `currentTime` to the draft's `dynamic` lines. Both use the configured time zone or the runtime's zone. The platform defaults to `process.platform`.

## Further Exploration

- [`@new-harness/context`](../../core/context/README.md) — sections, hooks, and assembly.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts this hook unless `environment: false`.

## Model Experience

### What the model sees

The system prompt carries `Time zone`, `Working directory` and `Platform`. The `Current time` line reflects the instant the request was assembled. It appears with other live facts before the final user question, or at the end if the history ends with another role.

### Token effect

Each request includes three system lines and one clock line. Clock readings do not accumulate in the conversation.

### KV Cache effect

Clock changes leave the system section and earlier history intact. Changing the time zone, directory or platform changes the section.

## Known Limitations

- Time uses the `en-CA` locale. An invalid time zone or date causes assembly to fail.
- The clock measures request assembly time. It does not record when the user wrote the message.
- This hook does not report the user, hostname or git branch.

## Dev Note

The context registry combines live facts from all hooks. The loop stores the resulting injection in `request/snapshot` so replay uses the recorded time without reading the clock.
