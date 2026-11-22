---
description: "The `ctx.context` assembly registry: ordered sections rendered into a system string, variables with `{{name}}` interpolation, tool schema sources, and hooks that can replace the whole `Assembly`."
kind: "package-reference"
---

# @new-harness/context

English | [中文](README.zh.md)

## Summary

`@new-harness/context` provides `ctx.context`, a `ContextRegistry` that assembles the material for one model call: ordered sections rendered into a `system` string, a variable table with `{{name}}` interpolation, history messages supplied by the caller, injected text inserted as trailing user messages, tool schemas collected from sources, and a hook chain that can replace the whole result. `assemble()` returns a frozen `Assembly` and nothing else: the package does not send requests, does not read or write records, and does not define message types — history arrives already projected, and request sending, message splicing, and snapshots belong to the loop. `agentId` and `recordId` are only identifiers passed through to sources and hooks; assembling a result depends on the input and the registry alone.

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

### Mount the service and register material

`ContextRegistry` extends Cordis `Service` and registers itself as `ctx.context`; it is also the package default export. Registrations are tied to the service fiber: every `register*` method returns a disposer that removes only that one entry. Sections, tool schema sources, and hooks reject duplicate names; variables stack instead, with the latest registration winning.

```text
import { Context } from 'cordis'
import ContextRegistry from './src/index.ts'

const ctx = new Context()
await ctx.use(ContextRegistry) // provides ctx.context

ctx.context.registerVariable('workspace', '/repo')
ctx.context.registerSection({ name: 'persona', text: 'You work in {{workspace}}.' })
ctx.context.registerToolSchemas({
  name: 'file-tools',
  schemas: () => [{ name: 'read_file', description: 'read a file', parameters: { type: 'object' } }],
})
ctx.context.registerHook({
  name: 'tag',
  apply: (assembly) => ({ ...assembly, system: `${assembly.system}\n\n[tag]` }),
})
```

`registerSection` takes `{ name, order?, text }`; `registerToolSchemas` takes `{ name, schemas(input) }` and calls `schemas()` exactly once per assemble; `registerHook` takes `{ name, order?, apply(assembly, input) }`; `registerVariable(name, value)` takes strings only.

### Assemble one step

```text
import { brandString } from '@new-harness/brand'
import type { AgentId } from '@new-harness/agent'
import type { RecordId } from '@new-harness/record'

const assembly = ctx.context.assemble({
  agentId: brandString<AgentId>('agent-1'),  // passed through to sources and hooks
  recordId: brandString<RecordId>('record-1'), // same: this layer never reads the record
  messages,                                    // history already projected by record
  injected: ['workspace note'],                // user messages inserted before the last user message
  tools: [readFileSchema],                     // caller-supplied declarations, merged with sources
  variables: { workspace: '/tmp' },            // this call only; overrides the registered value
})

assembly.system     // 'You work in /tmp.\n\n[tag]'
assembly.sections   // [{ name: 'persona', order: 0, text: 'You work in /tmp.' }]
assembly.messages   // history with the injected user message before the last user message
assembly.tools      // input tools first, then sources in registration order
assembly.variables  // merged table: { workspace: '/tmp' }
```

`messages` and `injected` are optional, so `assemble()` also works before any history exists. The input array is copied, never reused, and the returned `Assembly` — its object, its arrays, and every section, message, and tool in them — is frozen, one level deep. Tool `parameters` objects stay shared with their source.

### Injection placement

Injected strings become `role: 'user'` messages. They go immediately before the last history message when that message is a user message, and are appended at the end otherwise:

```text
history:  [user 'hi', assistant 'hello', user 'question']
injected: ['x', 'y']
messages: [user 'hi', assistant 'hello', user 'x', user 'y', user 'question']

history:  [user 'hi', assistant 'hello']
injected: ['note']
messages: [user 'hi', assistant 'hello', user 'note']
```

That placement keeps the current question as the model's last message and leaves the `system` prefix untouched between steps. With no history at all, injected strings are simply the whole message list.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package is a registry plus one pure-ish function. `assemble()` reads the registry, the input, and nothing else: no service lookup, no event, no record. Everything expensive or stateful — sending the request, remembering history, snapshotting — is deliberately outside, which is why the same registry can serve a loop, a test, or a one-off script, and why assembly is synchronous.

### Assembly pipeline

```text
registered variables ─┐
input.variables ──────┴─> merged table
                          ├─> sections: sort by (order, name) ─> interpolate {{name}} ─> system: join '\n\n'
                          ├─> messages: copy history, insert injections before the last user message
                          └─> tools: input.tools, then sources in registration order (duplicate name -> throw)
                                                │
                                                └─> hooks by (order, name): assembly -> assembly
                                                        │
                                                        └─> freeze one level deep
```

Each pass is independent of the others: hooks never change how sections are rendered or how tools are merged; they only see the finished assembly.

### Ordering

Sections and hooks share one rule: ascending `order` (missing means `0`), ties broken by `name` in code-unit order. `section.order` is resolved into the `ResolvedSection.order` field, so consumers never see `undefined`. `system` is the section texts joined with `\n\n`; an empty registry renders `''`, and so does a registry whose hooks removed every section.

### Interpolation

`{{name}}` placeholders — inner whitespace allowed, so `{{ name }}` and `{{name}}` are the same — are replaced from the merged variable table. A missing name throws `section "<section>" references undefined variable "<name>"`, naming both sides so the broken section is identifiable without a stack trace. Substitution is single-pass: a value that itself contains `{{other}}` is not expanded again.

### Tool schema merging

Input schemas come first, then each source's schemas in registration order. Names must be unique across everything:

- two schemas from `input.tools` → `duplicate tool schema "<name>" in the assemble input`
- two schemas from the same source → `duplicate tool schema "<name>" in source "<source>"`
- one schema each from two sources (or input plus a source) → `duplicate tool schema "<name>" from sources "<a>" and "<b>"`

A source that throws propagates its own error unchanged; assemble does not wrap it. Sources are called exactly once per assemble, in registration order, with the same `AssemblyInput` the caller passed.

### Hooks and freezing

Hooks receive the current assembly and the input, and each must return an object — `null`, a primitive, or `undefined` throws `hook "<name>" must return an assembly object`. Everything a hook returns is accepted as-is for the next hook and is frozen only at the very end, so a hook may replace sections, tools, messages, variables, or `system` wholesale.

Freezing copies one level: the assembly, `sections`, `tools`, `messages`, and `variables`, plus each element object, are frozen; a source-owned `ToolSchema.parameters` object is not. Mutation attempts on a frozen field fail, which is the intended signal that the assembly is a snapshot, not a builder.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `ContextRegistry`: four registration methods, `assemble()` and its passes, interpolation, merging, hooks, freezing; `ctx.context` augmentation |
| [`src/types.ts`](src/types.ts) | `AssemblyInput`, `Section`, `ToolSchemaSource`, `AssembleHook`, `ResolvedSection`, `Assembly` |
| [`tests/context.spec.ts`](tests/context.spec.ts) | the eighteen behavior contracts: ordering, interpolation, injection placement, tool merging, hooks, disposers, freezing |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the surrounding mechanics or the design this package follows.

- [`src/index.ts`](src/index.ts) — the whole assembly in one readable pass order.
- [`tests/context.spec.ts`](tests/context.spec.ts) — the eighteen behavior contracts, including every error message above.
- [`src/types.ts`](src/types.ts) — the shape a hook receives and returns, and the exact fields of `Assembly`.

-----

<a id="model-experience"></a>
## Model Experience

This package produces no model request; it produces the material a request is built from.

### What the model sees

Everything the loop puts into the request comes from the `Assembly`: `system` becomes the leading system message, `messages` becomes the conversation in order, and `tools` becomes the available tool declarations. Injected text is visible to the model as user messages, and history order is preserved exactly.

### Token effect

Nothing is counted, truncated, or estimated here. Every registered section contributes to `system` on every assemble, and every source contributes its schemas on every assemble, so token cost grows with the registry size and with history length. Trimming or budgeting belongs to the caller.

### KV Cache effect

Injection is inserted before the last user message instead of at the end, so the `system` prefix and the earlier history stay byte-identical between steps of the same turn — that is the one cache-relevant decision this package makes. Section order is stable as long as orders and names do not change.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the contract, not a task backlog.

- **No request, no record, no message types.** `assemble()` never sends anything, never reads a record, and borrows `LlmMessage` from the llm package. Provider message rules (for example tool-call pairing) are not validated here; the llm service checks the request only when the loop sends it.
- **Sections are plain strings.** No markdown structure, no headers, no per-section delimiter beyond `\n\n`, and no way to attach metadata to a section.
- **Interpolation is single-pass and string-only.** A value containing `{{name}}` is not expanded again, and variables cannot be numbers, objects, or lazy functions.
- **Freezing is one level deep.** `ToolSchema.parameters` remains shared with its source and can be mutated behind the assembly's back after the fact.
- **Hooks are trusted.** Only "must return an object" is checked; a hook can drop sections or tools, bypass ordering, or return fields of the wrong shape. Hooks also run after merging, so they cannot participate in ordering.
- **No caching or incremental assembly.** Every call re-runs every source and every hook, even when nothing changed.
- **Duplicate names are rejected, not overridden.** Sections, sources, and hooks have no replace/upsert; only variables stack.
- **Injected text is untyped.** Injected strings are always `role: 'user'` with no name, no role choice, and no de-duplication.
- **No token accounting.** The package neither counts nor trims `system`, messages, or tool schemas.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.
- The package has no demo script; `tests/context.spec.ts` is the executable reference.

`assemble()` must stay synchronous and side-effect free: if a change needs the registry to be read asynchronously, it belongs in a source or a hook, not in the assembly service. The eighteen contract tests are the reference for the behavior described above.

</details>
