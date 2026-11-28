---
description: "One-shot scheduled prompts: schedule_create, schedule_list, schedule_cancel; timers deliver into the agent inbox."
kind: "package-reference"
---

# @new-harness/schedule

English | [中文](README.zh.md)

## Summary

`@new-harness/schedule` registers `schedule_create`, `schedule_list`, and `schedule_cancel` through `mountScheduleTools(ctx, { agent })`. Each schedule is a one-shot timer: when due it sends the prompt into the agent's inbox with source `schedule`. Timers live in memory and are cleared when the tools unmount.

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
import { mountScheduleTools } from '@new-harness/schedule'

mountScheduleTools(ctx, { agent })
```

- `schedule_create { prompt, afterSeconds }` — delay 0.1–86400 s, returns `{ id, prompt, dueAt }`;
- `schedule_list {}` — pending schedules;
- `schedule_cancel { id }` — cancel before it fires.

## Understand the implementation

The delay is validated, converted to milliseconds, and stored with a `setTimeout`. When the timer fires it is removed from both maps and `agent.send({ content, source: 'schedule' })` is called inside a `try` so a disposed agent silently drops the reminder. `schedule_list` shows only pending entries; cancelled or fired ones disappear. The unmount disposer clears all remaining timers.

## Further Exploration

- [`@new-harness/jobs`](../../jobs/jobs/README.md) — background commands, a different kind of deferred work.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts these tools after the agent exists.

## Model Experience

### What the model sees

Three tools. A created schedule returns JSON; the reminder later arrives as a regular user message with source `schedule`, so the model handles it like any other input.

### Token effect

One tool call per schedule; the reminder is a normal turn.

### KV Cache effect

The reminder appends to history like any user message.

## Known Limitations and Deferred Work

- **In-memory.** A restart loses pending schedules.
- **One-shot.** No recurrence or cron.
- **No delivery confirmation.** The model cannot tell whether the reminder fired.
- **No timezone input.** Delay is relative seconds.
- **One agent.** All schedules target the agent passed at mount.

## Dev Note

Scheduling is a small timer registry, not a scheduler service: it exists so an agent can defer a prompt without a host-side cron. Persistence would be a separate concern.
