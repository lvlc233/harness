---
description: "`ctx.context` assembles system instructions, per-request context, message history and tool declarations."
kind: "package-reference"
---

# @new-harness/context

English | [中文](README.zh.md)

## Summary

`@new-harness/context` provides `ctx.context`. Its `assemble()` method returns a frozen `Assembly` with system instructions, tool declarations, ordered messages and the exact text injected for this request. Stable instructions belong in `system`. Hooks add live facts to `draft.dynamic`. The caller supplies history derived from a record. The loop sends requests and persists snapshots.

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
  name: 'clock',
  apply: (draft) => ({ ...draft, dynamic: [...draft.dynamic, new Date().toISOString()] }),
})
```

`registerSection` accepts `{ name, order?, text }`. `registerToolSchemas` accepts `{ name, schemas(input) }` and calls `schemas()` once per assembly. `registerHook` accepts `{ name, order?, apply(draft, input) }`. `registerVariable(name, value)` takes strings.

### Assemble one step

```text
import { brandString } from '@new-harness/brand'
import type { AgentId } from '@new-harness/agent'
import type { RecordId } from '@new-harness/record'

const assembly = ctx.context.assemble({
  agentId: brandString<AgentId>('agent-1'),  // passed through to sources and hooks
  recordId: brandString<RecordId>('record-1'), // same: this layer never reads the record
  messages,                                    // history already projected by record
  injected: ['workspace note'],
  tools: [readFileSchema],                     // caller-supplied declarations, merged with sources
  variables: { workspace: '/tmp' },            // this call only; overrides the registered value
})

assembly.system     // 'You work in /tmp.'
assembly.sections   // [{ name: 'persona', order: 0, text: 'You work in /tmp.' }]
assembly.injected   // ['[Harness context]\n<ISO time>', 'workspace note']
assembly.messages   // assembleMessages(messages, assembly.injected)
assembly.tools      // input tools first, then sources in registration order
assembly.variables  // merged table: { workspace: '/tmp' }
```

`messages` and `injected` are optional, so `assemble()` also works before any history exists. The input array is copied, never reused, and the returned `Assembly` — its object, its arrays, and every section, message, and tool in them — is frozen, one level deep. Tool `parameters` objects stay shared with their source.

### Injection placement

Hooks append facts to `draft.dynamic` in execution order. If any are present, the assembler joins them with newlines under a `[Harness context]` heading. This single entry comes first in `assembly.injected`, followed by the caller's `input.injected`. Without dynamic facts only caller injections appear.

Each entry becomes a `role: 'user'` message. If history ends with a user question, the injections go immediately before it. Otherwise they follow the history, keeping tool calls together with their results.

```text
history:  [user 'hi', assistant 'hello', user 'question']
injected: ['x', 'y']
messages: [user 'hi', assistant 'hello', user 'x', user 'y', user 'question']

history:  [user 'hi', assistant 'hello']
injected: ['note']
messages: [user 'hi', assistant 'hello', user 'note']
```

Assembly and replay use the same `assembleMessages(history, injected)` function. With empty history the result consists solely of injections.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

`assemble()` runs synchronously. Sources and hooks can read current facts. The registry itself neither reads records nor writes logs.

### Assembly pipeline

```text
registered variables ─┐
input.variables ──────┴─> merged table
                          ├─> sections: sort by (order, name) ─> interpolate {{name}} ─> system: join '\n\n'
                          └─> tools: input.tools, then sources in registration order (duplicate name -> throw)
                                                │
                                                └─> hooks by (order, name): draft -> draft
                                                        └─> combine dynamic facts + caller injections
                                                            └─> assembleMessages(history, injected) -> freeze
```

Hooks see the rendered system instructions and merged tool declarations. History remains available in `input.messages`. The assembler orders the messages after all hooks return.

### Ordering

Sections and hooks sort by ascending `order` (default `0`), breaking ties by `name` in code-unit order. The initial `system` joins section texts with `\n\n` and is empty when no sections are registered.

### Interpolation

`{{name}}` placeholders — inner whitespace allowed, so `{{ name }}` and `{{name}}` are the same — are replaced from the merged variable table. A missing name throws `section "<section>" references undefined variable "<name>"`, naming both sides so the broken section is identifiable without a stack trace. Substitution is single-pass: a value that itself contains `{{other}}` is not expanded again.

### Tool schema merging

Input schemas come first, then each source's schemas in registration order. Names must be unique across everything:

- two schemas from `input.tools` → `duplicate tool schema "<name>" in the assemble input`
- two schemas from the same source → `duplicate tool schema "<name>" in source "<source>"`
- one schema each from two sources (or input plus a source) → `duplicate tool schema "<name>" from sources "<a>" and "<b>"`

A source that throws propagates its own error unchanged; assemble does not wrap it. Sources are called exactly once per assemble, in registration order, with the same `AssemblyInput` the caller passed.

### Hooks and freezing

Each hook receives the current `AssemblyDraft` and the original `AssemblyInput`. Its returned draft goes to the next hook. Returning `null`, a primitive or `undefined` throws `hook "<name>" must return an assembly object`. A thrown hook error aborts assembly.

The final `Assembly` exposes `injected` and omits the draft field `dynamic`. The assembler freezes the result, variable table, arrays and their element objects. `ToolSchema.parameters` remains shared with its source.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `ContextRegistry` provides registration and assembly. `assembleMessages()` orders messages. |
| [`src/types.ts`](src/types.ts) | `AssemblyInput`, `Section`, `ToolSchemaSource`, `AssembleHook`, `AssemblyDraft`, `ResolvedSection`, `Assembly` |
| [`tests/context.spec.ts`](tests/context.spec.ts) | Ordering, interpolation, dynamic injection, tool merging, hooks, disposers and freezing |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the surrounding mechanics or the design this package follows.

- [`src/index.ts`](src/index.ts) — the whole assembly in one readable pass order.
- [`tests/context.spec.ts`](tests/context.spec.ts) covers merging runtime facts, injection order and failure behavior.
- [`src/types.ts`](src/types.ts) — the shape a hook receives and returns, and the exact fields of `Assembly`.

-----

<a id="model-experience"></a>
## Model Experience

This package produces no model request; it produces the material a request is built from.

### What the model sees

The loop combines `assembly.system` with the mode prompt, sends `assembly.messages` in order and declares `assembly.tools`. Dynamic facts belong to one request. The loop records `assembly.injected` in the request snapshot.

### Token effect

Nothing is counted, truncated, or estimated here. Every registered section contributes to `system` on every assemble, and every source contributes its schemas on every assemble, so token cost grows with the registry size and with history length. Trimming or budgeting belongs to the caller.

### KV Cache effect

Current time and live state can change on every request. `dynamic` keeps those changes at the injection point. System instructions, tool declarations and history edits also affect how much prefix the provider can reuse. The provider determines actual cache hits.

<a id="known-limitations"></a>
## Known Limitations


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

`assemble()` and its hooks return synchronously. Replay reads injections from the snapshot without invoking hooks.

</details>
