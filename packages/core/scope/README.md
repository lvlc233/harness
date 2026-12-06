---
description: "Scope identity, fiber-owned lifetime, near-to-far domain chains, layered registries, and scoped event dispatch."
kind: "package-reference"
---

# @new-harness/scope

English | [中文](README.zh.md)

## Summary

`@new-harness/scope` provides three things on top of Cordis fibers: identity, lifetime, and layering. A `Scope` is a frozen `{ key, ctx }` pair. `createScope(ctx, key)` opens an empty component fiber `scope:<key>` and hands back that fiber's context as the domain itself, so everything registered through `scope.ctx` — effects, listeners, services — lives inside the domain and dies with it. `scopeOf(ctx)` answers which live domain owns a context, and `chainOf(scope)` returns the domain chain from near to far along the fiber tree, so nesting follows context nesting and a parent's disposal cascades to the whole subtree. `ScopedLayers<T>` resolves registrations that have one global layer plus per-scope overlays, keyed by `Scope` objects rather than by strings. `scopeTarget(scope)` turns a domain into an event-dispatch carrier whose `[Context.filter]` lets a dispatch reach only the dispatching domain's ancestors and itself. The package adds no scheduler, no registry of its own, and no agent integration: lifetime is fiber lifetime, and the domain chain is the fiber chain.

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

### Open a domain

```text
import { Context } from 'cordis'
import { createScope } from './src/index.ts'

const ctx = new Context()
const domain = createScope(ctx, 'turn-42')
domain.ctx.effect(() => () => console.log('cleanup')) // runs when the fiber dies
domain.ctx.on('record/append', (record) => { /* ends with this domain */ })
```

The scope fiber is named `scope:<key>`, and `domain.ctx` is its context. The `Scope` object is frozen and exposes exactly two members: `key`, a label that never takes part in lookup, and `ctx`, the domain. There is no `parent`, `child()`, or `dispose()`; a domain ends when its fiber ends.

```text
await domain.ctx.fiber.dispose() // the domain is gone, and so is everything registered on it
```

### Look up ownership and the domain chain

```text
import { chainOf, scopeOf } from './src/index.ts'

scopeOf(domain.ctx)           // the domain itself
scopeOf(domain.ctx.extend())  // a derived context belongs to the same domain
scopeOf(new Context())        // undefined: not inside a live domain
chainOf(domain)               // [domain] for a top-level domain
```

`scopeOf()` walks the fiber ancestors of the given context and returns the nearest registered domain that is still live. Derived contexts (`extend()`, `isolate()`, `intercept()`, shadows) share the fiber of the context they came from, so they resolve to the same domain. Nesting is context nesting: `createScope(domain.ctx, key)` produces a child domain of `domain`, not a sibling.

Because the chain follows the fiber tree rather than a separate parent field, disposing a domain removes only its own registration. A context whose own domain was disposed still sits under a live ancestor domain, so `scopeOf()` for it returns that ancestor; once no live domain remains above it, it returns `undefined`.

```text
const outer = createScope(new Context(), 'outer')
const inner = createScope(outer.ctx, 'inner')

chainOf(inner)   // [inner, outer] — near to far, self included
await outer.ctx.fiber.dispose()
scopeOf(inner.ctx) // undefined: the whole chain is gone
```

### Resolve layered registrations

`ScopedLayers` holds one global layer plus one layer per domain. Reads resolve along `chainOf()` from near to far, then fall back to the global layer.

```text
import { ScopedLayers } from './src/index.ts'

const layers = new ScopedLayers<string>()
layers.insert(undefined, ctx, 'greeting', 'global')     // global layer
layers.insert(domain, ctx, 'greeting', 'scoped')        // domain layer
layers.get(domain, 'greeting')       // 'scoped'
layers.get(undefined, 'greeting')    // 'global'
layers.entries(domain)               // [['greeting', 'scoped']]
```

`insert(scope, owner, name, value)` writes the entry through `owner.effect(...)`, so the registration and its undo belong to the owner context: when the owner is disposed, only its own entry is removed. Names are unique per layer; inserting a duplicate name into the same layer throws before anything is written. A domain layer is created on its first insert and is removed when its last entry is removed or when the domain's fiber is disposed. Layers are keyed by the `Scope` object, so a new domain created with the same `key` starts with an empty layer.

`own(scope)` returns the read-only view of exactly that domain's layer, or `undefined` when the domain has no layer. `entries(scope)` merges the global layer and the chain farthest first, so a nearer layer overrides a farther one while the result keeps the insertion order of the layers it merged.

### Dispatch events within a domain chain

```text
import { scopeTarget } from './src/index.ts'

ctx.emit(scopeTarget(domain), 'record/append', record)
ctx.parallel(scopeTarget(domain), 'record/flush')
```

`scopeTarget(scope)` returns an object implementing `[Context.filter]`. Cordis calls it with the context that registered each listener; the object allows the listener when that context belongs to no domain, and otherwise only when the listener's domain is in `chainOf(scope)` — that is, an ancestor of the dispatching domain or the domain itself. Siblings and descendants do not receive the dispatch. The filter applies to the dispatch call, not to registration: listeners are still registered on the global event stream and receive unfiltered emits.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package separates "what a domain is" from "what registrations do". Its only identity is a Cordis fiber and a weak index from `fiber.ctx` to `Scope`; disposal, nesting, cascade, and event filtering are Cordis's fiber and dispatch semantics, not reimplemented here. That is why `scope.ctx` is enough to scope anything Cordis can scope, and why a parent's disposal cannot leave a live child behind.

```text
app ctx
└─ scope:harness          (top-level domain)
   ├─ scope:agent:1
   │  └─ scope:step-1
   └─ scope:agent:2
```

### Identity and lookup

`createScope(ctx, key)` creates the fiber with `ctx.use({ name: 'scope:<key>', apply() {} })`, freezes `{ key, ctx }`, and registers it in the weak index under `fiber.ctx`. `scopeOf()` and `chainOf()` walk `fiber.parent.fiber` and stop when a fiber's parent resolves back to itself — the root fiber. Lookups use `fiber.ctx` rather than the context they were handed, which is what makes derived contexts and isolates resolve to the same domain.

The index entry is removed from an effect on the domain's own fiber: `scope.ctx.effect(() => () => { scopes.delete(scope.ctx) })`. Both an explicit `fiber.dispose()` and a parent cascade run that disposer, so a cascaded child disappears from lookup without any disposal call of its own. Creating a domain under a disposed context fails with Cordis's `inactive context`, as does registering an effect on a disposed domain's context; the package does not catch either error.

### Layered resolution

`ScopedLayers` keeps `Map<name, T>` for the global layer and `Map<Scope, Map<name, T>>` for domain layers. `get()` walks `chainOf(scope)` near to far, returns the first layer containing the name, and falls back to the global map; `entries()` starts from the global entries and writes layers farthest to nearest, so nearer layers shadow farther ones and new names append in far-to-near order. `insert()` checks for a duplicate in the target layer before writing, and both the write and the undo run inside the `owner` context's effect. Undo deletes only its own entry (`target.get(name) !== value` leaves foreign entries alone) and removes the domain layer when it became empty and is still the same `Map` instance.

A domain layer registers one extra effect on `scope.ctx` when it is first created: when the domain's fiber is disposed, that effect removes the layer. `insert()` into a disposed domain therefore throws Cordis's `inactive context` from that effect instead of writing into a dead layer.

### Scoped dispatch

`scopeTarget()` returns a plain object whose `[Context.filter]` runs for every listener Cordis considers: it takes `scopeOf(listenerCtx)`, allows listeners with no domain, and otherwise allows only when `chainOf(dispatchScope).includes(listenerCtxDomain)`. The filter is applied by `_resolve()` during `emit`, `parallel`, `serial`, `bail`, and `waterfall` calls that pass the object as `thisArg`.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `createScope`, `scopeOf`, `chainOf`, `ScopedLayers`, `scopeTarget`, and the context-to-scope weak index |
| [`src/types.ts`](src/types.ts) | `Scope`: `key` and `ctx` |
| [`tests/scope.spec.ts`](tests/scope.spec.ts) | the twelve behavior contracts: creation, chains, cascade, lookup after disposal, layered resolution and recycling, scoped dispatch |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the surrounding mechanics or the design this package follows.

- [`src/index.ts`](src/index.ts) — one implementation class plus four functions and one exported class; the whole mechanism fits in one file.
- [`tests/scope.spec.ts`](tests/scope.spec.ts) — the twelve behavior contracts, including cascade, derived contexts, layer recycling, and event filtering.
- [`src/types.ts`](src/types.ts) — the two properties a scope exposes and what each one means.

-----

<a id="model-experience"></a>
## Model Experience

This package has no model-visible effect.

### What the model sees

Nothing. Domains group registrations; they do not produce messages, prompts, tool declarations, or any other request content.

### Token effect

None. The package holds no prompt text and counts no tokens.

### KV Cache effect

None. Domains do not affect the request prefix or message ordering.

<a id="known-limitations"></a>
## Known Limitations

These are current constraints of the contract, not a task backlog.

- **Chains come from the fiber tree.** There is no re-parenting, detaching, or moving a domain. A domain's ancestors are the domains registered on its fiber ancestors.
- **Layers are keyed by domain identity.** Two domains created with the same `key` are different domains and start with separate, empty layers.
- **Names are unique within a layer.** `insert()` throws synchronously on a duplicate; it never overwrites an existing entry.
- **Registration needs a live owner.** `insert()` writes through `owner.effect()`, so a disposed `owner`, or a disposed target domain, fails with Cordis's `inactive context` instead of leaving a stale entry.
- **Disposal is terminal.** After a domain's fiber is disposed, `scopeOf()` no longer finds that domain; registering on its context fails with `inactive context`.
- **Dispatch filtering is per call.** `scopeTarget()` filters a single `emit`/`parallel`/`serial`/`bail`/`waterfall` call when passed as `thisArg`; it does not isolate services, effects, or plugins.
- **Async work is not tracked.** A promise that captured `scope.ctx` keeps running after disposal unless it checks the fiber or a signal.
- **No agent or record awareness.** The package does not know agents; a per-agent domain is just `createScope(agent.ctx, key)` from the caller's side.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.
- The package has no demo script; `tests/scope.spec.ts` is the executable reference.

The package is deliberately thin: if a behavior is not fiber lifetime, a domain chain, layered resolution, or dispatch filtering, it does not belong here. The twelve contract tests are the reference for the behavior described above.

</details>
