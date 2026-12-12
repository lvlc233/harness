---
description: "Core composition rows for the harness: record/LLM/context/tools/agent services, JSONL session persistence, session resolution, approval policy, tool policy, and the built-in LLM providers with `<home>/llm.json` applied."
kind: "package-reference"
---

# @new-harness/bundle-core

English | [中文](README.zh.md)

## Summary

`@new-harness/bundle-core` exports `rows`, an ordered list of `RowMount<BaseComposeInput>` that mounts the services everything else depends on: `RecordStore`, `LlmRegistry`, `ContextRegistry`, `ToolRegistry`, `AgentRelationRegistry`, `AgentRegistry`, `AgentLoop`, `SessionPersistence`, and `LocalAttachmentService` (`ctx.attachments`); it then resolves the session id and model route, installs approval and tool policy, and mounts the built-in DeepSeek, Anthropic, and OpenAI-compatible presets plus any endpoint instance declared in `<home>/llm.json`, applying that file on top, including each provider's `policy` (retry / fallback / limits) executed by the registry's policy engine. `DEFAULT_ROUTE`, `registerProviders`, `loadProviderConfig`, and `applyProviderConfigs` live here too. `profileBundle` (`{ id: "@new-harness/bundle-core", rows }`) is the same list wrapped for `loadBundles()`, so a profile can name this package in its `bundles`. The package mounts no tools and registers no system-prompt sections; those are `@new-harness/bundle-tools` and `@new-harness/bundle-host`.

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
import { DEFAULT_ROUTE, rows } from '@new-harness/bundle-core'

const ctx = new Context()
const input = { options: {}, cwd: process.cwd(), home: '/tmp/home', state: { route: DEFAULT_ROUTE, llmWarnings: [], plugins: [] } }
await applyRows(ctx, rows, input)
console.log(input.state.route)       // resolved route
console.log(ctx.sessionPersistence)  // mounted service; open() is the entrance's job
```

Rows, in mount order:

| Row id | What it mounts / resolves |
|---|---|
| `records` | `RecordStore` (`ctx.records`) |
| `llm` | `LlmRegistry` (`ctx.llm`) |
| `context` | `ContextRegistry` (`ctx.context`) |
| `tools` | `ToolRegistry` (`ctx.tools`) |
| `agent-relation` | `AgentRelationRegistry` |
| `session-persistence` | `SessionPersistence` reading and writing `<home>/sessions/` |
| `attachments` | `LocalAttachmentService` storing images under `<home>/attachments/<sha256>.<ext>` |
| `session` | resolves `requestedSession` (`sessionId`, else the latest session for `resume`), the route (`options.route`, else the provider/model restored from the session header, else `DEFAULT_ROUTE`) and the Agent mode (`options.mode`, else the header's `mode`, else `react` for a new session only; loaded from `<home>/modes/<id>.md` over the built-ins) into `state`; a restored selection is written to `state.sessionModel` only when the entrance supplied no explicit `route` |
| `approval` | `PolicyApprovalProvider` from the `approve` callback |
| `tool-policy` | `guard` on the tool registry |
| `agent` | `AgentRegistry` (`ctx.agents`) |
| `agent-loop` | `AgentLoop` |
| `llm-providers` | the built-in descriptors, the endpoint instances declared in `<home>/llm.json`, and that file's per-provider config; each `policy` is applied through `configure()`, warnings land in `state.llmWarnings` |

## Understand the implementation

The order is the dependency order, and it also reproduces the mount order of the old single-function `createHarness` in `@new-harness/base`: services first, then scope/relation, then session persistence, then session resolution, then the agent services, then providers. Provider registration sits last in this bundle because the old code mounted providers after subagents; subagents now live in `@new-harness/bundle-host`, and provider mounting only writes factories into `ctx.llm`, so running it before the host rows changes nothing.

`BaseComposeInput` carries the entrance options plus the resolved `cwd`/`home`; `ComposeState` is the bag rows write while they mount. Only three fields are resolved by rows rather than the entrance: `route`/`requestedSession`/`mode` (the `session` row) and `llmWarnings` (the `llm-providers` row).

`session` does not open the session: it leaves the id in `state.requestedSession`. Opening, creating the agent, and mounting the post-session rows are the entrance's (`@new-harness/base`) job, which keeps `composeHarness()` free of a record dependency and lets the Web host decide when a session starts.

`state.sessionModel` is an extra field the `session` row fills: when an existing session is restored and the entry/configuration surface has no explicit `route`, the header's provider/model/reasoningEffort is a more specific layer than profile, and `@new-harness/base` uses it to build the mutable `selection` on the loop binding (the runtime switch entry point). An explicit `route` leaves it empty — this run's explicit intent wins and the saved selection does not participate.

The provider helpers were split out of `@new-harness/base`. `llm.json` is read once per compose, never blocks startup, and every diagnostic is a warning: a missing file has no providers and no warnings, a syntax error is one warning, and a structurally valid file with bad fields keeps the good parts and warns per bad path. A provider entry carries no model catalog — the only source is `ctx.llm.refreshModels()`, which discovers from the endpoint and caches the result — and may carry generation defaults (`reasoningEffort`, `maxTokens`, `temperature`); a bad value drops only that field with a warning, and `prepareCall()` layers the surviving defaults under explicit call controls. A provider entry can also carry exactly one credential source: `apiKeyEnv` (an environment-variable name) or `apiKey` (the key itself, for hosts that store it in `llm.json`); writing both is contradictory, so the whole provider entry is ignored with a warning and the key value never appears in a warning. It may also carry a `policy` with `retry`, `fallback`, and `limits`; that object is handed to `ctx.llm.configure()` as part of the provider config, so the registry's policy engine applies it per attempt. A rejected provider configuration is recorded as a warning and the provider stays `configured: false` while the rest keep working. A provider entry that declares `protocol` (`"openai"` or `"anthropic"`) is an **endpoint instance** rather than a built-in preset: the entry name is the provider id, `label` is the name shown to users, and `baseURL` is its only address source — the preset's default host, `baseURLEnv`, and `apiKeyEnv` are not inherited, so an endpoint that forgets its key fails instead of quietly calling someone else's host. An endpoint instance without `baseURL` is not mounted and gets its own warning.

`HarnessOptions.generation` carries the explicit generation values resolved by the entrance (CLI flags over the profile route row); `@new-harness/base` puts it into the loop binding as `controls`, and the loop merges it with these provider defaults per step.

`HarnessOptions.budget` carries the optional session token budget. Core has no budget row: the `session` row shape-checks a restored header budget with `normalizeSessionBudget()` and exposes it as `state.budget`; `@new-harness/base` resolves explicit-option-over-header, persists an explicit budget back through `updateMeta()`, and passes the mutable limits/used state to the loop. A malformed header budget fails the restore instead of silently dropping the limit.

Provider failure policy lives under `providers.<id>.policy`: `retry` (`{ attempts, baseDelayMs?, maxDelayMs? }`; `attempts: 0` means no retry), `fallback` (`[{ provider, model? }]`), and `limits` (`{ concurrency?, requestsPerMinute? }`). A fallback target must already be mounted; an unmounted target is dropped with a warning and the rest of the policy stays in effect. Limits are per provider and shared across calls: `concurrency: 1` serialises that provider's attempts, and `requestsPerMinute` queues over a 60-second sliding window instead of rejecting. Applied policies produce an `llmWarnings` line (`llm.json: providers.deepseek.policy applied (retry=2 fallback=openai/gpt-4o limits=2/60)`); `providers` shows them as a `policy:` line, and `providers --json` carries the provider's `policy` field.

## Further Exploration

- [`@new-harness/base`](../base/README.md) — applies these rows, opens the session, and creates the agent.
- [`@new-harness/bundle-tools`](../tools/README.md) — the capability rows that mount tools on top of these services.
- [`@new-harness/bundle-host`](../host/README.md) — environment, subagents, telemetry, prompts, plugins, compaction.
- [`@new-harness/profile`](../../boot/profile/README.md) — `RowMount` and `applyRows`.
- [`@new-harness/llm`](../../core/llm/README.md) — the provider registry, discovery cache, and `configure()` validation.
- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md) — session files and metadata.

## Model Experience

### What the model sees

Nothing directly: these rows mount services and resolve config. Providers choose the endpoint and key variable, and the discovered catalog stays display metadata, all outside the request.

### Token effect

None. No tool schema, no prompt section, and no message is produced here.

### KV Cache effect

None. The route selected here decides which model answers, but does not change the prompt text.

## Known Limitations

- **Fixed row order.** `rows` is a frozen array; order is the contract. A caller that wants a different order composes its own list.
- **The `session` row is resolution, not opening.** It is a row so the route decision stays inside the bundle that already owns persistence, but it mounts nothing; opening happens in `@new-harness/base`.
- **One state bag.** Rows share `ComposeState` by writing fields; reading a field before its writer produces `undefined` instead of a compile error.
- **Wire protocols are still code.** `llm.json` can define any number of endpoints, but only over the two protocols this package mounts (`openai`, `anthropic`); a third wire protocol needs a new adapter package or an injected `llmFactory`.
- **Image token estimation reads the provider id, not the protocol.** `estimateImageTokensFor()` in `@new-harness/agent-loop` dispatches on `openai` / `deepseek` / `anthropic` by id, so an endpoint instance under another id falls back to the generic estimate even when it speaks the OpenAI wire format.
- **The catalog is not a whitelist.** A model id absent from the discovered catalog is still sent to the provider unchanged.
- **One fallback level.** `fallback` targets are tried in declaration order and do not use their own fallback chains.
- **Fallback targets use their provider's current config.** A target is a provider/model route; the registry builds it with that provider's configuration at call time.
- **Type-only dependency on `@new-harness/base`.** `BaseComposeInput` reuses `HarnessOptions`; the import is erased at runtime, so there is no runtime cycle, but the two packages refer to each other.
- **The budget is header state, not a row.** It survives resume/fork because the session header carries it, but no service owns it: `createHarness()` rebuilds the used counters from the record, and a profile cannot mount a different budget implementation.

## Dev Note

This package absorbed `providers.ts` and `llm-config.ts` from `@new-harness/base` when the composition was split. This package's `tests/llm-config.spec.ts` covers the config parser, policy filtering and apply semantics; `@new-harness/base`'s `tests/base.spec.ts` covers the composed behavior end to end. When the row order changes, update the table above and re-check `@new-harness/base`'s order comment, which repeats the same sequence.
