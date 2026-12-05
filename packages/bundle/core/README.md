---
description: "Core composition rows for the harness: record/LLM/context/tools/scope/agent services, JSONL session persistence, session and preset resolution, approval policy, tool policy, and the built-in LLM providers with `<home>/llm.json` applied."
kind: "package-reference"
---

# @new-harness/bundle-core

English | [中文](README.zh.md)

## Summary

`@new-harness/bundle-core` exports `rows`, an ordered list of `RowMount<BaseComposeInput>` that mounts the services everything else depends on: `RecordStore`, `LlmRegistry`, `ContextRegistry`, `ToolRegistry`, `ScopeRegistry`, `AgentRelationRegistry`, `AgentRegistry`, `AgentLoop`, `SessionPersistence`, and `LocalAttachmentService` (`ctx.attachments`); it then resolves the session id, preset, and model route, installs approval and tool policy, and mounts the DeepSeek, Anthropic, and OpenAI-compatible providers from their descriptors with `<home>/llm.json` applied on top, including the optional `limits` and `fallback` resilience wrappers. `DEFAULT_ROUTE`, `registerProviders`, `loadProviderConfig`, and `applyProviderConfigs` live here too. `profileBundle` (`{ id: "@new-harness/bundle-core", rows }`) is the same list wrapped for `loadBundles()`, so a profile can name this package in its `bundles`. The package mounts no tools and registers no system-prompt sections; those are `@new-harness/bundle-tools` and `@new-harness/bundle-host`.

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
import { Context } from 'cordis'
import { applyRows } from '@new-harness/profile'
import { DEFAULT_ROUTE, rows } from '@new-harness/bundle-core'

const ctx = new Context()
const input = { options: {}, cwd: process.cwd(), home: '/tmp/home', state: { route: DEFAULT_ROUTE, llmWarnings: [], plugins: [] } }
await applyRows(ctx, rows, input)
console.log(input.state.route)       // resolved route
console.log(input.state.preset)      // resolved preset or undefined
console.log(ctx.sessionPersistence)  // mounted service; open() is the entrance's job
```

Rows, in mount order:

| Row id | What it mounts / resolves |
|---|---|
| `records` | `RecordStore` (`ctx.records`) |
| `llm` | `LlmRegistry` (`ctx.llm`) |
| `context` | `ContextRegistry` (`ctx.context`) |
| `tools` | `ToolRegistry` (`ctx.tools`) |
| `scope` | `ScopeRegistry` (`ctx.scopes`) |
| `agent-relation` | `AgentRelationRegistry` |
| `session-persistence` | `SessionPersistence` reading and writing `<home>/sessions/` |
| `attachments` | `LocalAttachmentService` storing images under `<home>/attachments/<sha256>.<ext>` |
| `session` | resolves `requestedSession` (`sessionId`, else the latest session for `resume`), the preset (`options.preset` or the session's stored preset), and the route (`options.route`, else the provider/model restored from the session header, else the preset's, else `DEFAULT_ROUTE`) into `state`; a restored selection is also written to `state.sessionModel` |
| `approval` | `PolicyApprovalProvider` from the preset's `approval` rules or the `approve` callback |
| `tool-policy` | `guard` on the tool registry, plus the read-only policy when the preset asks for it |
| `agent` | `AgentRegistry` (`ctx.agents`) |
| `agent-loop` | `AgentLoop` |
| `plan-mode` | `PlanModeService` (`ctx.planMode`): registers/removes the plan policy section and declares `exit_plan_mode`; `createHarness()` attaches it after the session opens |
| `llm-providers` | the three descriptors, retry/fallback/limit wrappers, and `<home>/llm.json`; warnings land in `state.llmWarnings` |

## Understand the implementation

The order is the dependency order, and it also reproduces the mount order of the old single-function `createHarness` in `@new-harness/base`: services first, then scope/relation, then session persistence, then session resolution, then the rows that read the resolved preset, then the agent services, then providers. Provider registration sits last in this bundle because the old code mounted providers after subagents; subagents now live in `@new-harness/bundle-host`, and provider mounting only writes factories into `ctx.llm`, so running it before the host rows changes nothing.

`BaseComposeInput` carries the entrance options plus the resolved `cwd`/`home`; `ComposeState` is the bag rows write while they mount. Only two fields are resolved by rows rather than the entrance: `route`/`preset`/`requestedSession` (the `session` row) and `llmWarnings` (the `llm-providers` row). Everything after the `session` row reads `state.preset`, so a different order would silently change approval and tool policy.

`session` does not open the session: it leaves the id in `state.requestedSession`. Opening, creating the agent, and mounting the post-session rows are the entrance's (`@new-harness/base`) job, which keeps `composeHarness()` free of a record dependency and lets the Web host decide when a session starts.

`state.sessionModel` is an extra field the `session` row fills: when an existing session is restored and the entry/configuration surface has no explicit `route`, the header's provider/model/reasoningEffort is a more specific layer than profile/preset, and `@new-harness/base` uses it to build the mutable `selection` on the loop binding (the runtime switch entry point). An explicit `route` leaves it empty — this run's explicit intent wins and the saved selection does not participate.

### Plan mode (the `plan-mode` row)

Plan mode is session-level state. `PlanModeService` keeps it in the **session header** (`SessionMeta.plan`) instead of adding a record event:

- resume and fork recover it by folding the header, with no event projection or replay logic; a fork copies the header field.
- whether it was in effect for a step is visible in `request/snapshot.system` (the policy section is there or it is not), so "applies from the next request" has log evidence without inventing an event type.
- a switch writes the session header first and only then updates memory; a failed write leaves the state unchanged, and the caller's error means "not switched".

While active the service registers a `plan-policy` section through `ctx.context.registerSection()` (order 30, after the main system text, project instructions and the MCP section) and removes it on exit; `@new-harness/base` calls `attach(sessionId, restored state)` after opening the session. This layer is a **soft constraint**: it only changes the system prompt, never the tool catalog — `exit_plan_mode` is declared in both states and checks the state when it runs.

Leaving plan mode requires human review: `HarnessOptions.reviewPlan` is the only channel (the CLI asks in the terminal, the Web host uses the approval overlay, tests inject a stub). Without a channel the tool result says `this host has no plan review channel` and fails closed; when the channel throws or the user rejects, the tool returns a failure result and plan mode stays active — it never approves by default. A rejection with feedback puts that feedback into the tool result, so the next request's model sees it. Plan mode blocks no tool by itself; deployments that need hard limits configure the sandbox and approval policy.

`reviewPlan` is deliberately not an extension of the approval seam: `ctx.approval.decide()` is a command-shaped boolean (may this run?), while plan review needs the plan body plus two outcomes (approve / reject with feedback), and it is a product-level interaction (a session has exactly one plan review open at a time), not a second generic approval service. The harness option layer therefore carries one minimal channel, and the transports reuse what each entrance already has (the Web approval broker, the CLI terminal); the approval seam is untouched.

The header's `plan` is shape-checked: a non-boolean value fails the restore with an explicit error (guessing `false` would silently drop plan mode), and `attach()` / `set()` also validate the boolean at runtime.

The provider helpers are moved verbatim from `@new-harness/base`. `llm.json` is read once per compose, never blocks startup, and every diagnostic is a warning: a missing file is `({}, [])`, a syntax error is one warning, and a structurally valid file with bad fields keeps the good parts and warns per bad path. A provider entry may also carry generation defaults (`reasoningEffort`, `maxTokens`, `temperature`); a bad value drops only that field with a warning, and `prepareCall()` layers the surviving defaults under explicit call controls. A rejected provider configuration is recorded as a warning and the provider stays `configured: false` while the rest keep working.

`HarnessOptions.generation` carries the explicit generation values resolved by the entrance (CLI flags over the profile route row); `@new-harness/base` puts it into the loop binding as `controls`, and the loop merges it with these provider defaults per step.

`HarnessOptions.budget` carries the optional session token budget. Core has no budget row: the `session` row shape-checks a restored header budget with `normalizeSessionBudget()` and exposes it as `state.budget`; `@new-harness/base` resolves explicit-option-over-header, persists an explicit budget back through `updateMeta()`, and passes the mutable limits/used state to the loop. A malformed header budget fails the restore instead of silently dropping the limit.

`llm.json` may also carry `limits` (`{ concurrency?, requestsPerMinute? }`) and `fallback` (`[{ provider, to, model? }]`), both applied here through `@new-harness/llm-resilience`. `limits` is global: the three built-in providers share one FIFO quota, so `concurrency: 1` serialises calls across providers, and `requestsPerMinute` queues over a 60-second sliding window instead of rejecting. `fallback` switches to `to` only when the primary fails before its first event; `to` must already be mounted and differ from `provider`, otherwise the entry is ignored with a warning. The wrappers compose from outside in as limit → fallback → retry → provider: one logical call holds one permit, retries happen inside an attempt, fallback runs after that attempt's retries are exhausted. Both keys are optional, and without them no wrapper is installed. Applied and ignored entries are reported as `llmWarnings` lines (`llm.json: limits applied (...)`, `llm.json: fallback[0] applied: "deepseek" → "openai"`, `llm.json: fallback[0].to "ghost" is not mounted and was ignored`), so `providers [--json]` shows them next to the catalog without a new field.

## Further Exploration

- [`@new-harness/base`](../base/README.md) — applies these rows, opens the session, and creates the agent.
- [`@new-harness/bundle-tools`](../tools/README.md) — the capability rows that mount tools on top of these services.
- [`@new-harness/bundle-host`](../host/README.md) — environment, subagents, telemetry, prompts, plugins, compaction.
- [`@new-harness/profile`](../../boot/profile/README.md) — `RowMount` and `applyRows`.
- [`@new-harness/llm`](../../core/llm/README.md) — the provider registry, catalog merge, and `configure()` validation.
- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md) — session files and metadata.

## Model Experience

### What the model sees

Nothing directly: these rows mount services and resolve config. Providers choose the endpoint, key variable, and catalog metadata, all outside the request.

### Token effect

None. No tool schema, no prompt section, and no message is produced here.

### KV Cache effect

None. The route selected here decides which model answers, but does not change the prompt text.

## Known Limitations and Deferred Work

- **Fixed row order.** `rows` is a frozen array; order is the contract. A caller that wants a different order composes its own list.
- **The `session` row is resolution, not opening.** It is a row so the preset/route decision stays inside the bundle that already owns persistence, but it mounts nothing; opening happens in `@new-harness/base`.
- **One state bag.** Rows share `ComposeState` by writing fields; reading a field before its writer produces `undefined` instead of a compile error.
- **The built-in provider set is fixed.** DeepSeek, Anthropic, and one OpenAI-compatible provider; another vendor needs `llmFactory` or a new adapter, and `llm.json` can only configure ids that are already mounted.
- **The catalog is not a whitelist.** A model id absent from descriptors and `llm.json` is still sent to the provider unchanged.
- **One fallback level.** `fallback` targets are tried in declaration order and do not use their own fallback chains.
- **Fallback targets use the startup snapshot.** They are built from the parsed `llm.json` config; the primary provider reads the registry's current config.
- **Type-only dependency on `@new-harness/base`.** `BaseComposeInput` reuses `HarnessOptions`; the import is erased at runtime, so there is no runtime cycle, but the two packages refer to each other.
- **The budget is header state, not a row.** It survives resume/fork because the session header carries it, but no service owns it: `createHarness()` rebuilds the used counters from the record, and a profile cannot mount a different budget implementation.
- **Plan mode has one fixed level and stays soft.** The policy text lives in `PLAN_POLICY_SECTION` (not configurable in v1); the tool catalog is unchanged, so the model can still call any tool — use the sandbox and approval rules for hard limits.
- **A switch applies immediately; there is no pending state.** `set()` writes the header and then updates memory and the section at once; a request that is already built is unaffected and the next request (including the next step of the same turn) assembles with the new state. DSH's pending concept only exists for exit review, and here the exit itself is immediate.
- **The review channel comes from the entrance.** Without `reviewPlan`, `exit_plan_mode` fails closed; on the Web side, a missing browser connection means the review hangs until it times out and is treated as a rejection.
- **A profile may delete the row.** With `compose` dropping `plan-mode`, the harness still works: `Harness.planMode` is always false, `setPlanMode()` fails with a clear error, and there is no `exit_plan_mode`.

## Dev Note

This package absorbed `providers.ts` and `llm-config.ts` from `@new-harness/base` when the composition was split. `tests/llm-config.spec.ts` in that package still covers the config parser and apply semantics; `tests/base.spec.ts` covers the composed behavior end to end; this package's `tests/resilience.spec.ts` covers the `limits`/`fallback` wiring. When the row order changes, update the table above and re-check `@new-harness/base`'s order comment, which repeats the same sequence.
