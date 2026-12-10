---
description: "Host integration rows: environment context, subagent/team tools, telemetry, system-prompt and AGENTS.md sections, plugin host, history compaction, plus the post-session title/feedback/schedule/goal rows."
kind: "package-reference"
---

# @new-harness/bundle-host

English | [中文](README.zh.md)

## Summary

`@new-harness/bundle-host` exports two ordered row lists. `rows` mounts host integration that does not need an open session: the environment hook (`Current time`, `Working directory`, platform), `SubagentRuntime` with the local provider, the `delegate` tool, the `team` tool, local telemetry, the `harness` system-prompt section (explicit `systemPrompt` or the built-in default), the nearest `AGENTS.md` chain as a second section, the `<home>/plugins` package host, and the `ctx.compaction` service. `sessionRows` mounts what only exists after the entrance opened a session and created the agent: the session title (explicit or auto-derived) and the `feedback`, `schedule_create`, and goal tools. `profileBundle` (`{ id: "@new-harness/bundle-host", rows, sessionRows }`) wraps both lists for `loadBundles()`.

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
import { Context } from 'cordis'
import { applyRows } from '@new-harness/profile'
import { rows, sessionRows } from '@new-harness/bundle-host'

const ctx = new Context()
await applyRows(ctx, rows, input)        // BaseComposeInput; needs state.route from the core session row
// entrance: persistence.open(), ctx.agents.create()
await applyRows(ctx, sessionRows, { ...input, opened, agent })
```

`rows`, in mount order, with the option that switches each off (the switch rows also accept the same switch as a `compose` row `config`, see below the table):

| Row id | Mounts | Off switch |
|---|---|---|
| `environment` | time/timezone/cwd/platform hook on every assembly | `environment: false` or row `config: { "enabled": false }` |
| `present` | `ctx.present`: the derived state catalog goes into every system prompt (every mode, including chat) and `present` record events validate against it | always on; row `config: { "enabled": false }` |
| `subagents` | `SubagentRuntime` plus the local provider (route, home, cwd) | `subagents: false` or row `config: { "enabled": false }` |
| `delegate` | the `delegate` tool | `subagents: false` |
| `team` | `team` tool (the script `workflow` comes from the tools bundle) | `subagents: false` or `team: false` or row `config: { "enabled": false }` |
| `telemetry` | local telemetry at `<home>/telemetry.jsonl` | `telemetry` not `true`, or row `config: { "enabled": false }` |
| `system-prompt` | the `harness` context section (`systemPrompt` or the built-in default) | always on; text via row `config: { "text": "..." }` |
| `project-instructions` | the nearest `AGENTS.md` chain as the `project-instructions` section | `instructions: false` or row `config: { "enabled": false }` |
| `plugins` | `<home>/plugins/*.mjs` modules | `plugins: false` or row `config: { "enabled": false }` |
| `compaction` | the `ctx.compaction` service, bridged to `loop/before-step` (pressure) and `loop/context-overflow` (one recovery attempt) | always on; config via row `config` (default `DEFAULT_HISTORY_BUDGET_TOKENS`) |

The config-consuming rows declare a `configSchema`: the boolean rows take `{ "enabled"?: boolean }` (for `telemetry` the default is `false`), `system-prompt` takes `{ "text"?: string }`, and `compaction` takes the schema exported by `@new-harness/compaction` (`COMPACTION_CONFIG_SCHEMA`), the same object `boot/profile` uses for its catalog. The row config wins over the matching option, and fields it omits fall back to `input.options`, so a profile without a config behaves as before. For `system-prompt` the precedence is row `config.text` → `options.systemPrompt` → the built-in default.

`sessionRows`, in mount order:

| Row id | Mounts | Off switch |
|---|---|---|
| `session-title` | explicit title write, or the first-user-message auto-title watcher | `title` given means explicit write |
| `feedback` | the `feedback` tool writing `<home>/feedback.jsonl` | `feedback: false` or row `config: { "enabled": false }` |
| `schedule` | `schedule_create` bound to the created agent | `schedule: false` or row `config: { "enabled": false }` |
| `goal` | goal tools bound to `<home>` | `goal: false` or row `config: { "enabled": false }` |

## Understand the implementation

`delegate` and `team` also depend on the `subagents` row through `state.subagents`: the `subagents` row records whether the runtime is actually mounted, and the two tool rows return early when it is not. That is what makes `compose` able to delete the `subagents` row without leaving `delegate` mounted against a missing `ctx.subagents`. The split between the two lists is not stylistic: `watchAutoTitle` needs the opened record, `feedback` needs the session id, and `schedule_create` needs the agent handle, so those rows cannot mount before `ctx.sessionPersistence.open()` and `ctx.agents.create()` have run. Everything in `rows` only registers hooks, listeners, tools, and context sections, which the loop reads at request time, so mounting the whole batch after the core and tools bundles is behavior-neutral.

Compared with the old single-function `createHarness`, the order within the host batch is preserved (`environment → present → subagents → delegate → team → telemetry → system-prompt → project-instructions → plugins → compaction`). The relative position of `environment` (used to mount before the agent service) and `plugins` (used to mount before web/sandbox/shell) changed because the bundles are applied in a fixed core → tools → host order; neither depends on being first.

Compaction is a service mount: the row constructs `new Compaction(ctx, config, { deriveEntries: deriveMessageEntries, renderMessage: toLlmMessage })`, so request assembly, replay and the service share one fold and one renderer. Automatic compaction is driven by two loop events the row subscribes to: `loop/before-step` calls `compact()` with `trigger: 'pressure'`, and `loop/context-overflow` calls it with `trigger: 'overflow'`. The overflow listener returns `true` — meaning "space was freed, retry the step" — for both outcomes that free space: a written checkpoint (`applied`) and a prune-only run whose pressure fell back under the threshold (`nothing` / `pruned-enough`). Every other outcome returns `false` and the loop ends the turn with the stable context-window text. The row's own config defaults to `DEFAULT_HISTORY_BUDGET_TOKENS` (`32_000`, exported by `@new-harness/compaction`; `boot/profile`'s base row mirrors the same constant); `compose` replaces it wholesale, and an empty `{}` therefore leaves the service without a budget or window (`NO_CAPACITY` on manual/overflow compaction).

Auto-title is best effort: it listens for the first `user/message` on the record, derives a single-line title, and writes session metadata; an explicit `title` skips the watcher entirely.

## Further Exploration

- [`@new-harness/base`](../base/README.md) — applies `rows`, opens the session, creates the agent, then applies `sessionRows`.
- [`@new-harness/bundle-core`](../core/README.md) — services, route resolution, and providers.
- [`@new-harness/bundle-tools`](../tools/README.md) — capability rows.
- [`@new-harness/subagent`](../../agent/subagent/README.md), [`@new-harness/tool-subagent`](../../agent/tool-subagent/README.md), [`@new-harness/tool-team`](../../agent/tool-team/README.md) — the delegation layer.
- [`@new-harness/plugin`](../../plugin/plugin/README.md) — plugin discovery and lifecycle.
- [`@new-harness/session-title`](../../session/title/README.md) — auto-title derivation.
- [`@new-harness/compaction`](../../compaction/compaction/README.md) — the `ctx.compaction` service, the checkpoint/prune events, and the config schema.

## Model Experience

### What the model sees

The `harness` sentence(s), the environment block, the `present` state catalog (states, forms, live content flag, protocol), the nearest `AGENTS.md` text, and the `delegate`/`team`/`feedback`/`schedule_create`/goal tool schemas; the script `workflow` schema comes from the tools bundle.

### Token effect

Every assembly appends the environment block, so the time line changes per request. The `present` catalog is recomputed per request (owner reads, no cache), so its content flags also change. `AGENTS.md` adds its full text to the system prompt; disabling `instructions` removes it. `delegate`/`team` add tool schemas only when subagents are enabled; the script `workflow` schema comes from the tools bundle.

### KV Cache effect

The environment block changes with the current time and the `present` content flags change as the session runs, so the tail of the system prompt is not cache-stable; the `harness` section and the `AGENTS.md` section are stable and keep their prefix reusable.

## Known Limitations

- **Two lists instead of one.** `sessionRows` exists because the row contract hands every row the same input, and those four rows need an opened session/agent. A single list would force assertions or lazy handles inside the rows.
- **Rewrites the environment block every turn.** The time line prevents a fully stable system prompt; it is a hook by design (`@new-harness/environment-context` explains why).
- **No prompt section removal.** Once `system-prompt` registers the `harness` section there is no option to drop it.
- **Title is best effort.** Auto-title only takes the first user message, never regenerates, and never blocks a turn.
- **Plugins load after tools.** A plugin sees a fully mounted context; a plugin that assumed its tools register before the shell tool would need its own ordering.
- **No hot reload.** `rows` run once per compose.

## Dev Note

Rows were lifted from `@new-harness/base` one branch at a time, so base no longer owns prompt text or the compaction row. The compaction row is the only row that both mounts a service and subscribes to loop events; keeping that bridge here rather than inside the loop preserves the one-way dependency (loop never imports compaction).
