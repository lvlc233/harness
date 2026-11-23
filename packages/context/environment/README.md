---
description: "Assembly hook that appends current time, time zone, working directory, and platform to the system prompt on every turn."
kind: "package-reference"
---

# @new-harness/environment-context

English | [中文](README.zh.md)

## Summary

`@new-harness/environment-context` registers an assembly hook named `environment`. On every assembly it appends four lines to the system prompt: current time (formatted in the chosen time zone), time zone, working directory, and platform. Nothing is written to disk; the text is recomputed each turn.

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
import { mountEnvironmentContext } from '@new-harness/environment-context'

const off = mountEnvironmentContext(ctx, {
  cwd: process.cwd(),
  timeZone: 'Asia/Shanghai',
})
off()
```

`now()` can be injected for deterministic tests.

## Understand the implementation

The hook runs with `order: 50` and returns a new assembly: the previous `system` followed by the environment text, plus an `environment` section at order 50. Time is formatted with `Intl.DateTimeFormat('en-CA', { dateStyle: 'medium', timeStyle: 'long' })`. The time zone defaults to the runtime's zone; the platform defaults to `process.platform`.

## Further Exploration

- [`@new-harness/context`](../../core/context/README.md) — sections, hooks, and assembly.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts this hook unless `environment: false`.

## Model Experience

### What the model sees

Four extra lines at the end of the system prompt, every turn. They answer "what time is it" and "where am I" without a tool call.

### Token effect

About 100 characters per turn.

### KV Cache effect

The changing time invalidates the system prompt prefix after it; providers with prefix caching lose that tail each turn. Disable with `environment: false` if this matters.

## Known Limitations and Deferred Work

- **No locale choice.** Formats in English regardless of conversation language.
- **No clock updates between turns.** Time is sampled at assembly.
- **Cache cost.** The timestamp prevents a fully stable system prefix.
- **No other environment facts.** No user, hostname, or git branch.
- **Ordered last.** Other hooks with higher order run after it.

## Dev Note

This is a hook, not a section, because the value changes every turn. Keeping it a hook means the context registry stays the only owner of prompt assembly.
