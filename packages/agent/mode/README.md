---
description: "The Agent mode contract: capability types, organization (single / tool-loop / sequence) and default policies, parsed from <home>/modes/<id>.md and consumed by the loop and the base assembly — no presets, skeletons, providers, models or tool names."
kind: "package-reference"
---

# @new-harness/mode

English | [中文](README.zh.md)

## Summary

`@new-harness/mode` owns the definition of an Agent mode. A mode is the **capability organization contract** of the agent runtime: it answers exactly three questions — which capability *types* the run needs, how those capabilities are organized (`single`, `tool-loop`, `sequence`), and which default policies apply. Capability implementations (providers), the concrete model and tool selection for one run, topology projections and data are not part of a mode.

The package ships built-in `chat` and `react` modes, parses and validates `<home>/modes/<id>.md`, lets a same-named file override a built-in mode, and fails closed on unknown fields — including the old `skeleton` / `nodes` / `model` / `tools` / `provider` shapes.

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

### Load the mode a session runs

```ts
import { loadMode } from '@new-harness/mode'

const mode = await loadMode(home, 'react')
// { id: 'react', capabilities: {...}, organization: { kind: 'tool-loop' }, ... }
```

`loadMode(home, id)` reads `<home>/modes/<id>.md` when it exists (overriding the built-in mode with the same id) and falls back to the built-in mode otherwise. An id that is neither a built-in nor a file is an error — there is no silent default here. The `react` fallback when no mode is requested is applied by the core bundle's `session` row (`DEFAULT_MODE_ID`); the assembly layer (`@new-harness/base`) fails closed only when it resumes an existing session whose header carries no `mode`.

### Write and list modes

```ts
import { formatMode, loadModes, writeMode } from '@new-harness/mode'

await writeMode(home, {
  id: 'review',
  description: 'Read-only review loop',
  prompt: 'Review the diff and report findings. Do not edit files.',
  capabilities: { model: { required: true }, tools: { required: false } },
  organization: { kind: 'tool-loop' },
})

const modes = await loadModes(home) // built-ins overridden by same-name files, plus custom files
```

`formatMode(mode)` returns the exact file text; `writeMode()` normalizes and validates before writing, so a written file always reads back through `loadMode()`.

### Validate without I/O

```ts
import { assertOrganizationCapabilities, normalizeMode } from '@new-harness/mode'

const mode = normalizeMode(value) // throws on unknown fields / bad shapes
assertOrganizationCapabilities(mode) // throws when the organization needs an undeclared capability
```

Both the assembly layer and the loop call `assertOrganizationCapabilities()`: a `tool-loop` without the `tools` capability, or a `single` organization that marks `tools` as required, fails before a model call is made.

## Understand the implementation

### Layers

| Layer | Lives here? | Example |
|---|---|---|
| capability type (abstract contract) | yes | `model`, `tools`, `approval`, `sandbox`, `memory`, `skills`, `mcp`, `attachments` |
| organization (semantics of progress) | yes | `single`, `tool-loop`, `sequence` |
| default policies | yes | `planning: true` |
| capability implementation (provider) | no | the mounted LLM provider, tool registry, sandbox provider |
| binding (implementation + parameters for one run) | no | `LoopBinding.route`, `LoopBinding.selection`, `LoopBinding.budget` |
| topology projection | no | an optional control-state graph derived from the organization |
| data | no | messages, events, records, artifacts |

### File format

`<home>/modes/<id>.md` is a front matter block plus a body prompt:

```md
---
id: staged
description: "Sequence: one inference without tools, then a tool loop."
capabilities:
  model:
    required: true
  tools:
    required: false
organization:
  kind: sequence
  phases:
    - id: plan
      organization: single
    - id: execute
      organization: tool-loop
---

Walk the phases in order. The `plan` phase is a single reasoning step without tools.
```

Rules enforced by `parseMode()` / `normalizeMode()`:

- the file must start with `---` and close the front matter with `---`;
- front matter keys are exactly `id`, `description`, `capabilities`, `organization`, `policies`; the body is the `prompt` (a `prompt:` key in front matter is rejected);
- `id` is lower-case kebab-case and must match the file name;
- capability keys are the eight types above; each value is `{ required: boolean }` — a concrete model or tool name is an unknown capability or unknown field and fails;
- `organization` is a string (`single` / `tool-loop`) or `{ kind: 'sequence', phases: [...] }`; a sequence phase is `{ id, organization }`, where `organization` is limited to `single` / `tool-loop`;
- `policies` currently accepts `planning: boolean` only; it is a session policy, not a built-in mode default, and the assembly layer rejects it on a mode with no `tool-loop` phase because `exit_plan` would be uncallable.

### Built-in modes

| id | capabilities | organization | policies |
|---|---|---|---|
| `chat` | `model` required | `single` | — |
| `react` (default) | `model` required, `tools` declared (optional) | `tool-loop` | — |

Planning is not a built-in mode: it is a session-level policy from the `planning` row in `@new-harness/bundle-core`, switched by a human, never picked by the judge.

## Further Exploration

- [`@new-harness/loop`](../loop/README.md) — executes `single` / `tool-loop` / `sequence` and fails closed on missing capabilities.
- [`@new-harness/base`](../../bundle/base/README.md) — resolves the mode per home, persists it in the session header and appends `mode.prompt` to the system prompt.
- [`@new-harness/bundle-core`](../../bundle/core/README.md) — the `session` row resolves the mode id and restores it on resume.
- [Project Concepts](../../../docs/项目概念.md#agent-模式) — the definition this package implements.

## Model Experience

The model never sees the mode as a structure. It sees the mode's `prompt` appended to the system prompt, the tool surface the organization allows (`single` declares no tools at all; `tool-loop` and the execute phase of a sequence do), and — when the `planning` policy is active — the planning policy section. Nothing in the request names a provider or a mode id.

## Known Limitations

- **No topology and no graph execution.** `organization` is the semantics; the optional topology projection described in the philosophy is not built here, and no node/edge structure is stored.
- **Capability availability is checked where a service exists.** The loop checks `model`, `tools`, `attachments`, `approval` and `sandbox` at runtime; `memory`, `skills` and `mcp` are declaration-only because there is no runtime service to query, and the assembly layer only checks the rows/options it can observe.
- **Sequence phases are ordered but not transactional.** A failed phase fails the whole turn; there is no per-phase retry or rollback.
- **Policies are a default, not an override.** `planning` seeds a new session; an explicit value already persisted in the session header wins.
- **No live reload.** Mode files are read when a harness is assembled; changing one takes effect on the next `createHarness()`.

## Dev Note

- `src/types.ts` — the vocabulary (`AgentMode`, capability ids, organization).
- `src/validate.ts` — single source of truth for validation; `normalizeMode()` and `assertOrganizationCapabilities()` are pure.
- `src/frontmatter.ts` — the file protocol, built on `yaml`.
- `src/builtins.ts` — the three built-in modes; they are frozen constants.
- `src/store.ts` — file I/O (`loadMode`, `loadModes`, `writeMode`), override semantics and the `id == file name` rule.
- `tests/mode.spec.ts` — contract tests for the built-ins, the file format, validation and override/read-write.
