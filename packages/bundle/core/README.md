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
| `llm-providers` | the three descriptors, retry/fallback/limit wrappers, and `<home>/llm.json`; warnings land in `state.llmWarnings` |

## Understand the implementation

The order is the dependency order, and it also reproduces the mount order of the old single-function `createHarness` in `@new-harness/base`: services first, then scope/relation, then session persistence, then session resolution, then the rows that read the resolved preset, then the agent services, then providers. Provider registration sits last in this bundle because the old code mounted providers after subagents; subagents now live in `@new-harness/bundle-host`, and provider mounting only writes factories into `ctx.llm`, so running it before the host rows changes nothing.

`BaseComposeInput` carries the entrance options plus the resolved `cwd`/`home`; `ComposeState` is the bag rows write while they mount. Only two fields are resolved by rows rather than the entrance: `route`/`preset`/`requestedSession` (the `session` row) and `llmWarnings` (the `llm-providers` row). Everything after the `session` row reads `state.preset`, so a different order would silently change approval and tool policy.

`session` does not open the session: it leaves the id in `state.requestedSession`. Opening, creating the agent, and mounting the post-session rows are the entrance's (`@new-harness/base`) job, which keeps `composeHarness()` free of a record dependency and lets the Web host decide when a session starts.

`state.sessionModel` is an extra field the `session` row fills: when an existing session is restored and the entry/configuration surface has no explicit `route`, the header's provider/model/reasoningEffort is a more specific layer than profile/preset, and `@new-harness/base` uses it to build the mutable `selection` on the loop binding (the runtime switch entry point). An explicit `route` leaves it empty — this run's explicit intent wins and the saved selection does not participate.

The provider helpers are moved verbatim from `@new-harness/base`. `llm.json` is read once per compose, never blocks startup, and every diagnostic is a warning: a missing file is `({}, [])`, a syntax error is one warning, and a structurally valid file with bad fields keeps the good parts and warns per bad path. A provider entry may also carry generation defaults (`reasoningEffort`, `maxTokens`, `temperature`); a bad value drops only that field with a warning, and `prepareCall()` layers the surviving defaults under explicit call controls. A rejected provider configuration is recorded as a warning and the provider stays `configured: false` while the rest keep working.

`HarnessOptions.generation` carries the explicit generation values resolved by the entrance (CLI flags over the profile route row); `@new-harness/base` puts it into the loop binding as `controls`, and the loop merges it with these provider defaults per step.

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

## Dev Note

This package absorbed `providers.ts` and `llm-config.ts` from `@new-harness/base` when the composition was split. `tests/llm-config.spec.ts` in that package still covers the config parser and apply semantics; `tests/base.spec.ts` covers the composed behavior end to end; this package's `tests/resilience.spec.ts` covers the `limits`/`fallback` wiring. When the row order changes, update the table above and re-check `@new-harness/base`'s order comment, which repeats the same sequence.
