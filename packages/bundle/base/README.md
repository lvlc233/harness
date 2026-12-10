---
description: "Base harness entry: load the bundles a profile selects, apply its compose patch to their rows, open or restore a JSONL session, create one conversational agent, and return the context, agent, record, session id, home, provider and compose diagnostics, telemetry, plugins, and dispose()."
kind: "package-reference"
---

# @new-harness/base

English | [中文](README.zh.md)

## Summary

`@new-harness/base` is the entry every surface shares. `createHarness(options)` loads the bundles the profile selects (`options.profile.bundles`, defaulting to the same three ordered bundles — `@new-harness/bundle-core` for services/session/provider resolution, `@new-harness/bundle-tools` for file/search/git/shell/mcp/lsp/web/skill tools and the sandbox, and `@new-harness/bundle-host` for environment, subagents, telemetry, system prompt, plugins, compaction), applies the profile's `compose` overrides to their rows, then opens or restores the JSONL session, creates one agent bound to that record and model route, and mounts the post-session rows (title, feedback, schedule, goal). It returns the context, agent handle, record, session id, home, provider diagnostics as `llmWarnings`, compose diagnostics as `composeWarnings`, telemetry, plugin results, and `dispose()`. The returned harness also carries a `modelSelection` snapshot and `selectModel()`: a switch is written into the session header and applies from the next model request. `composeHarness(ctx, options)` is the same assembly without opening a session or creating the agent; `DEFAULT_ROUTE` is re-exported from the core bundle.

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
import { createHarness } from '@new-harness/base'

const harness = await createHarness({ resume: true })
harness.agent.send({ content: 'hello' })
await harness.agent.whenIdle()
console.log(harness.record.deriveMessages().at(-1))
console.log(harness.llmWarnings) // [] when <home>/llm.json is absent or fully valid
console.log(harness.composeWarnings) // [] unless a compose override was ignored

console.log(harness.modelSelection) // current { provider, model, reasoningEffort? } snapshot
await harness.selectModel({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'low' })
harness.agent.send({ content: 'use the new model' }) // the next request uses the switch

console.log(harness.planning) // whether planning is active (session-level, kept by resume/fork)
await harness.setPlanning(true) // the next request's system prompt gains a plan policy section; the tool catalog is unchanged
await harness.setPlanning(false)

console.log(harness.budget) // undefined or { maxInputTokens?, maxOutputTokens?, maxTotalTokens }
console.log(harness.budgetUsage) // { inputTokens, outputTokens, totalTokens } accumulated from recorded usage
await harness.setBudget({ maxTotalTokens: 100_000 }) // persists to the session header; the next budget check uses it
await harness.setBudget(undefined) // clears it

// Manual compaction: idle-only and independent of the token threshold. `busy` means
// the agent was not idle; `nothing`/`nothing-to-compact` means there is no safe span
// to replace; service failures are thrown as `CompactionError`, never swallowed.
console.log(await harness.compactNow())

await harness.dispose()
```

Leaving planning requires human review: `Harness` never prompts by itself; entrances provide the channel through the `reviewPlan` option (the CLI asks in the terminal, the Web host uses the approval overlay). Without a channel, `exit_plan` fails closed.

Options:

- `profile` — a `ResolvedProfile` from `loadProfile(home, name)`: `bundles` picks the bundle packages (empty or absent means core → tools → host), `compose` patches their rows (`disabled`, whole-`config`, `insert.before/after`); a patched row reads its `config` in `mount()` (a `compose` config wins over the matching option and unspecified fields fall back to it), and entries that cannot be applied become `composeWarnings` instead of errors;
- `cwd` — working directory for the file tools, default `process.cwd()`;
- `home` — harness home, default `HARNESS_HOME` or `<cwd>/.harness`; provider configuration is read from `<home>/llm.json`;
- `mode` — Agent mode id. A same-named file in `<home>/modes/<id>.md` overrides the built-in mode; the built-ins are `chat` (single inference, no tools), `react` (tool loop, the default) and `plan-execute` (single plan phase → tool-loop execute phase). A mode declares capability types, organization and policies — never a provider, model or tool name. Unknown ids and invalid selected mode files fail at startup;
- `route` — `{ provider, model }`, default `deepseek/deepseek-chat`;
- `generation` — explicit `{ reasoningEffort?, maxTokens?, temperature?, stop? }` handed to the loop as its `controls`; `prepareCall()` layers it over `llm.json` provider defaults and model metadata. `stop` has no default layer and only travels when the caller set it;
- `apiKey` — passed to DeepSeek, default `DEEPSEEK_API_KEY`;
- `openaiApiKey`, `openaiBaseUrl`, `anthropicApiKey` — explicit credentials and endpoint for the built-in providers; they win over environment variables and `llm.json`;
- `sessionId` — open that session (a new one is created when it does not exist, unless `resume` is also set);
- `resume` — without `sessionId`, restore the latest session;
- `systemPrompt` — replace the default system section;
- `title` — optional display title written to session metadata;
- `instructions` — read `AGENTS.md` from cwd and ancestors, default `true`;
- `sandbox` — `true` for the local policy gate, `'windows-low'` for Windows low-integrity shell/job commands, `false` to disable; MCP/LSP/plugins are not confined;
- `environment` — inject time/timezone/cwd/platform, default `true`;
- `skills` — load `<home>/skills`, default `true`;
- `mcp` — start `<home>/mcp.json` servers, default `true`;
- `lsp` — start `<home>/lsp.json` language servers, default `true`;
- `memory` — register memory tools, default `true`;
- `sessionTools` — register `session_search`/`session_list`, default `true`;
- `guard` — a `ToolGuard` installed on the registry (read-only tools, allow/deny);

- `budget` — session token budget `{ maxInputTokens?, maxOutputTokens?, maxTotalTokens }` (`maxTotalTokens` required). It is session-cumulative: usage from every recorded `assistant/attempt` counts (completed, failed and cancelled attempts alike), the running total is rebuilt from the record on resume, and a limit is exceeded only when the used amount is strictly greater. Explicitly passing it writes the session header; omitting it keeps the header's existing budget. A turn that crosses a limit fails with `budget exceeded: <component> <used>/<limit>` before any further request or tool call;

- `telemetry` — append local telemetry to `<home>/telemetry.jsonl`, default `false`;
- `subagents` — mount `delegate` and the subagent runtime, default `true`;
- `team` — mount the `team`/`workflow` tools, default `true`;
- `schedule` — mount `schedule_create`, default `true`;
- `feedback` — mount `feedback`, default `true`;
- `goal` — mount the goal tools, default `true`;
- `plugins` — load `<home>/plugins/*.mjs`, default `true`;
- `search` — optional web search backend; without it `web_search` is not registered;
- `ask` — optional human-question implementation; without it `ask_user` is not registered;
- `approve` — approval callback; registered as a `ctx.approval` provider consumed by shell and jobs;
- `reviewPlan` — the plan review channel `(request: { plan }) => Promise<{ approved, feedback? }>`; `exit_plan` leaves planning only through it. Omitted means the tool fails closed. The Web entrance wires it to the approval overlay, the CLI to a terminal prompt;
- `llmFactory` — replace the provider factory entirely: only `route.provider` is registered, no built-in provider is mounted, and a matching `llm.json` entry still applies (tests, other backends).

Lower-level entry points:

`resolveHarnessOptions()` is the single place that merges the precedence layers, and every entrance calls it: profile `rows` → `settings.json` → explicit input. `settings` is an optional layer — `chat`/`run`/`tui` pass it, Web and SDK/headless do not read `settings.json`. `assembleHarnessOptions(options)` re-runs the merge for an already-shaped `HarnessOptions` (Web host options, or `createHarness({ profile })` itself); that is what makes `createHarness({ profile })` honor the profile's `rows`, and why passing an entrance-resolved options object again is idempotent.

```text
import { Context } from 'cordis'
import { composeHarness } from '@new-harness/base'

const ctx = new Context()
const composed = await composeHarness(ctx, { cwd, home })
// rows are mounted; nothing is opened yet
console.log(composed.route, composed.llmWarnings, composed.plugins)
console.log(composed.sessionRows) // already patched by profile.compose
```

## Understand the implementation

`composeHarness()` builds one shared input (`options`, resolved `cwd`/`home`, and a mutable `state` bag), then loads the bundle names — `options.profile.bundles` when it is non-empty, `DEFAULT_BUNDLE_NAMES` (`@new-harness/bundle-core`, `@new-harness/bundle-tools`, `@new-harness/bundle-host`) otherwise — with `loadBundles()`, flattens their `rows`/`sessionRows` in that order with `resolveComposeRows(bundles, options.profile.compose)`, and mounts the result with one `applyRows()` call. With no profile this is byte-for-byte the old `core.rows` → `tools.rows` → `host.rows` order, because no row id repeats across the three bundles. Within core, the `session` row resolves the requested session id, the model route and the Agent mode into `state` before approval and tool policy read them. Providers, prompt sections, plugins, and the compaction service are mounted before the agent exists; that is why they are in the pre-session lists. A profile without the host bundle has no `compaction` row, so `ctx.compaction` is absent: nothing compacts history automatically or on request.

After composing, `createHarness()` runs the loop's own `assertModeCapabilities()` so a `required` capability with a runtime service (`model`, `tools`, `attachments`, `approval`, `sandbox`) fails closure at startup, then opens the session (`sessionId`, or the latest one for `resume`, or a new id; with `resume` plus an explicit `sessionId` the file must already exist), rejects a restored session whose header has no `mode`, writes provider/model/mode metadata when the session is new (an explicitly requested `mode` is written back to an existing session too), creates the agent with the resolved mode, its `prompt` as the loop binding's extra system text and no compaction binding (compaction is a service the agent loop calls through its events), creates it in the harness root domain (`agents.create({ domain: harnessScope })`, where `harnessScope = createScope(ctx, 'harness')`) so every agent domain hangs under one root and inherits the root's tool layer, and applies the composed `sessionRows` (title, feedback, schedule, goal — whatever the bundles and overrides left) with an input that carries the opened session and the agent handle.

Restoring an existing session treats the header's provider/model as the restorable model selection and its `mode` as the restorable mode: an explicit entry `route` / `mode` still wins, otherwise the header values are used. A current-format session always carries `mode`; if it is missing, startup fails instead of falling back to `react`. `createHarness()` passes `{ provider, model, reasoningEffort? }` as a **mutable** `selection` object into the loop binding. The loop re-reads it before building every request, so `selectModel()` only has to update it in place for the next request to use the new model. `selectModel()` writes the session header first and leaves the in-memory selection alone when that write fails. A request that is already streaming keeps the selection it started with.

Planning follows the same shape of "assembly holds state, the entrance provides the capability": core's `planning` row creates `ctx.planning`, and `createHarness()` calls `attach(sessionId, state restored from the header ?? (mode.policies.planning === true))` after opening the session, wiring the `reviewPlan` callback into the service and the `exit_plan` tool. A header value written by the user (`plan: true` / `plan: false`) wins; when the header has never carried `plan`, the mode's `policies.planning` decides the initial state. No built-in mode seeds it today: `plan-execute` expresses planning through its sequence, not through the session policy. Planning requires a `tool-loop` phase because the policy asks the model to call `exit_plan`; `setPlanning(true)` on a `single`-only mode (for example `chat`) and an initial `plan: true` on such a mode both fail explicitly. `Harness.planning` / `setPlanning()` are the public facade; a switch writes the session header first and then registers/removes the `plan-policy` section, so the next request assembles with the new state. When a profile drops the `planning` row, `ctx.get('planning')` is absent: the getter is always false and `setPlanning()` fails with a clear error.

Session token budget uses the same owned-by-assembly pattern. `createHarness()` resolves the explicit `budget` option or the header's stored one, rebuilds the used counters by summing the record's `assistant/attempt` usage (completed, failed and cancelled attempts included), and passes that single mutable `{ limits?, used }` object into the loop binding as `budget`. The loop only increments `used` and reads `limits`; it does not persist anything. `Harness.setBudget()` validates, writes the session header first (a failed write leaves the in-memory budget unchanged and throws), then swaps `limits` on the same object, so the next step's check uses it. `Harness.budgetUsage` is a snapshot computed on read. An explicit option wins over and is written back over the header's budget; passing no option keeps the stored budget, and only `setBudget(undefined)` clears it. An attempt that reports no `usage` contributes nothing — the projection never invents numbers.

Queueing and steering are two different paths. `Harness.queueMessage()` puts a message into the in-process `SessionInbox` FIFO: after the current turn ends it is sent in enqueue order, and a failure or cancellation never swallows the rest of the queue — the failed turn keeps its own `turn/end` outcome in history, and the host writes one delivery-failure line to stderr; `queuedMessages()` / `removeQueuedMessage()` let an entrance list and delete messages that have not started yet. The queue has no header and no record entry, is cleared on `dispose()`, and is not restored by resume — a message enters the record as `user/message` (source `queue`) only when it actually runs. `Harness.steerMessage()` delegates to `ctx.agentLoop.steer()`: it injects only into a running turn and returns false when none is in progress; it never opens a turn, and the message lands in the current turn's record with source `steer`.

`dispose()` disposes the agent, then explicitly awaits `ctx.sessionPersistence.flush()`, then calls `ctx.fiber.dispose()`. Row cleanups and service teardown run through that fiber cascade, in reverse mount order; the persistence flush lands before the cascade, so the session file is complete when the promise resolves. The queue is cleared before the agent is disposed, so queued messages are never flushed during shutdown.

The persistence backend's `flush()` doubles as the loop's checkpoint barrier: before a model request, before top-level tool bodies, and before the next step the loop waits for durability and fails closed if it fails; on resume the backend repairs dangling tool calls with an explicit unknown result. Those behaviors live in the loop and persistence packages — `createHarness()` only mounts both.

## Further Exploration

- [`@new-harness/bundle-core`](../core/README.md) — services, session resolution, providers, and `<home>/llm.json`.
- [`@new-harness/bundle-tools`](../tools/README.md) — the capability rows.
- [`@new-harness/bundle-host`](../host/README.md) — environment, present catalog, subagents, prompts, plugins, compaction, post-session tools.
- [`@new-harness/profile`](../../boot/profile/README.md) — `RowMount`, `applyRows`, `loadBundles`, `resolveComposeRows`.
- [`@new-harness/loop`](../../agent/loop/README.md) — the driver that runs turns.
- [`@new-harness/mode`](../../agent/mode/README.md) — the capability organization contract, built-in modes and `<home>/modes/<id>.md`.
- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md) — session files.
- [`@new-harness/llm-deepseek`](../../llm/deepseek/README.md), [`@new-harness/llm-openai`](../../llm/openai/README.md), [`@new-harness/llm-anthropic`](../../llm/anthropic/README.md) — the provider descriptors mounted by the core bundle.
- [`@new-harness/compaction`](../../compaction/compaction/README.md) — the `ctx.compaction` service behind `Harness.compactNow()`.

## Model Experience

### What the model sees

A system section, the environment block, the nearest `AGENTS.md` chain, the recovered history, the mode's `prompt` appended after the assembled system text, and every tool schema the mode's organization allows (`single` declares none). Provider configuration never reaches the prompt: it selects an endpoint, a key variable, and catalog metadata, all outside the request.

### Token effect

The system section, environment block, instructions, conversation history, and tool schemas are sent on every step; file tool results are appended as tool messages. Disabling tool rows removes their schemas.

### KV Cache effect

A stable system section and prefix allow provider-side prefix reuse; the environment time line and new tool results append at the end.

## Known Limitations

- **One main agent per harness.** Subagents and teams can be started at runtime, but the context has exactly one primary agent handle.
- **Bundle order is the profile's.** The default is core → tools → host; `profile.bundles` reorders or drops whole bundles, and `compose` can delete or reposition individual rows. A reorder that breaks a documented dependency (a provider moved behind its consumer) fails at mount time — only the `subagents` → `delegate`/`team` cascade is enforced in code.
- **Compose cannot add rows.** `compose` patches rows a bundle exported; new rows need a bundle that exports them.
- **Post-session rows need the entrance.** `title`/`feedback`/`schedule`/`goal` are mounted by `createHarness()`; calling `composeHarness()` alone leaves them out.
- **No reconfiguration.** `createHarness()` runs once per process/session; there is no hot reload of `llm.json`, skills, MCP servers, or plugins.
- **Sandbox is policy or write confinement.** `sandbox-local` is a command denylist; `windows-low` confines writes but does not restrict reads or network. File tools enforce the working-directory boundary; shell runs a command only after the approval hook allows it and `sandbox.prepare()` accepts the cwd/command.
- **The built-in provider set is fixed.** DeepSeek, Anthropic, and one OpenAI-compatible provider; another vendor needs `llmFactory` or a new adapter.
- **A bad provider configuration never stops startup.** Every diagnostic is a warning on `llmWarnings`; a provider that fails validation stays `configured: false` until the next successful `configure()`.
- **A switch writes only the session header, no new event.** `selectModel()` updates the header's provider/model/reasoningEffort and the in-memory selection; `request/header` events written before the switch keep the old route, so the log still shows which model each step actually used. It does not check that the provider is configured or the model is in a catalog — `ctx.llm` reports that at call time. When the entry/configuration surface supplies an explicit `route`, a restored session uses that route instead of the saved selection.
- **Planning requires a tool-loop phase.** The policy asks the model to call `exit_plan`, so `setPlanning(true)` (and an initial `plan: true` restored from a header) fails on a `single`-only mode instead of sending an unrunnable policy. `setPlanning()` only writes the header's `plan` and registers/removes the prompt section; it never changes the tool catalog. When a profile drops the `planning` row, `setPlanning()` reports an error instead of silently succeeding.
- **Mode capability checks have one implementation.** `assertModeCapabilities()` in `@new-harness/loop` verifies the `required` capabilities that have a runtime service (`model`, `tools`, `attachments`, `approval`, `sandbox`) at startup and again per turn; `memory`, `skills` and `mcp` are declaration-only because there is no service to query, and the host rows decide their availability. Unknown mode ids and invalid mode files are errors, never silent fallbacks.
- **The budget is a usage gate, not a request-size limiter.** It counts the `usage` a provider reports, so a provider that omits usage cannot be budgeted; it never truncates history or estimates prompt tokens. A limit exactly equal to the used amount still runs — only strictly exceeding it fails. Cost/currency is not considered, and `budgetUsage` starts from the resumed prefix, so a fork inherits its prefix's usage.
- **`setBudget()` writes only the header.** Running steps keep their already-built request; the new limits apply from the next check, and an already-over-budget session fails on its next step. Reads of `budgetUsage` are fresh snapshots; the counters themselves live in the loop binding.

## Dev Note

This package is deliberately thin now: it owns `HarnessOptions`, `Harness`, bundle selection, compose application, session opening, agent creation, and dispose. Everything it used to mount inline lives in the three bundles; `providers.ts` and `llm-config.ts` moved into `@new-harness/bundle-core`.

`tests/base.spec.ts` covers composition behavior end to end (the default-equivalence check). `tests/mode.spec.ts` covers the mode path: default `react`, `chat` without a tool surface, a same-name mode file overriding a built-in, `mode` persisted in the session header and restored on resume, `plan-execute`'s planning default, and fail-closed behaviour for unknown modes, invalid files and missing capabilities. `tests/profile-compose.spec.ts` adds the profile path: a core-only bundle set that must still complete a turn, `compose` disabling `web`/`subagents`, and an `insert.before` that flips the relative order of `todo` and `tool-fs` tool schemas. `tests/row-config.spec.ts` covers the config seam end to end: a `compose` config on `sandbox`/`compaction`/`memory`/`goal` changes what mounts, an invalid compaction config fails at mount time, an omitted field falls back to `HarnessOptions`, and a profile with no row config produces the same tool set as the default. `tests/compaction-integration.spec.ts` is the wiring-level end-to-end: a scripted provider runs through the real harness, so the pressure path writes a checkpoint at `loop/before-step` (the next request folds it and is shorter) and the overflow path writes one after a first `CONTEXT_WINDOW` failure (the loop retries, the turn completes); both assert `replayRequests()` rebuilds every sent request field by field. `tests/llm-config.spec.ts` covers `<home>/llm.json` parsing, warning paths, and apply semantics against temp directories and fake descriptors, so it needs no key and no network. `new-harness providers --json` prints the provider list, the discovery cache and warnings; `--refresh` asks each endpoint for its model list first.
