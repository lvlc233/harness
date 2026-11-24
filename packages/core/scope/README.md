---
description: "Scoped registration domains backed by Cordis fibers: `createScope()`, `scopeOf()`, and the `ctx.scopes` registry that creates, indexes, queries, and cascades scope disposal."
kind: "package-reference"
---

# @new-harness/scope

English | [中文](README.zh.md)

## Summary

`@new-harness/scope` provides scoped registration domains on top of Cordis fibers. `createScope(ctx, key)` opens an empty component fiber and returns a `Scope` whose `ctx` is that fiber's context: everything registered through it — event listeners, effects, services — lives inside the domain and dies with it. Disposing a scope disposes its fiber, and Cordis cascades that disposal to nested scopes, so a parent's disposal takes the whole subtree with it. The package also provides `ctx.scopes`, a `ScopeRegistry` that creates scopes by key, indexes them, and answers `get`, `has`, `list`, `active`, and `childrenOf`. It adds no scheduler, no event routing or filtering, and no agent integration: cascade is fiber cascade, and "activity" is an explicit `track()` counter rather than a scan of registrations.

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

### Mount the registry and open a scope

`ScopeRegistry` extends Cordis `Service` and registers itself as `ctx.scopes`; it is also the package default export. Mounting it provides the registry, and the first `root()` call creates the root scope `root`. `createScope(ctx, key)` is the lower-level entry point for a scope that is not registered by key.

```text
import { Context } from 'cordis'
import { ScopeRegistry, createScope } from './src/index.ts'

const ctx = new Context()
await ctx.use(ScopeRegistry) // provides ctx.scopes

const scope = ctx.scopes.create('turn-42') // child of the root scope
scope.ctx.effect(() => () => console.log('cleanup')) // runs when the scope dies
scope.ctx.on('record/append', (record, event) => { /* ends with this domain */ })
```

The scope fiber is named `scope:<key>`, `scope.ctx` is that fiber's context, and `scope.parent` is the scope that owned the context the scope was created under — `undefined` for a top-level `createScope(ctx, key)` on an app context.

### Track activity and nest children

`active` does not inspect registrations; it reports the `track()` count. `child()` opens a scope under this scope's own fiber.

```text
const release = scope.track() // count one activity for this domain
console.log(scope.active)     // true
const child = scope.child('step-1') // nested under scope.ctx
release()
console.log(scope.active, scope.disposed) // false false: the domain is still alive
```

`track()` throws once the scope is disposed, and the returned disposer is idempotent: calling it twice decrements once. A scope that is disposed reports `active` as `false` even if a `release` was never called, so `active` never outlives `disposed`.

### Query from the registry

```text
ctx.scopes.get('turn-42')                 // Scope | undefined
ctx.scopes.has('turn-42')                 // boolean
ctx.scopes.list()                         // every live scope, sorted by key
ctx.scopes.active()                       // only scopes with unreleased track() counts
ctx.scopes.childrenOf(ctx.scopes.root())  // direct children of the root
await ctx.scopes.root().dispose()         // cascades to every scope under it
```

`list()`, `active()`, and `childrenOf()` return frozen arrays sorted by key in code-unit order. A scope leaves the registry as soon as it is disposed, whether by itself or by a parent cascade. Keys are unique per registry: creating a key that already exists throws `scope "<key>" is already registered`, and the candidate scope is disposed before the throw, leaving the existing scope untouched. `root()` creates on first access and recreates it if it was disposed.

### Look up which scope a context belongs to

```text
import { scopeOf } from './src/index.ts'

scopeOf(scope.ctx)          // the scope itself
scopeOf(scope.ctx.extend()) // a derived context belongs to the same scope
scopeOf(new Context())      // undefined: not inside any live scope
```

`scopeOf()` walks the context's fiber ancestors and returns the nearest scope that still exists. That makes nesting follow context nesting: `createScope(derived, key)` where `derived` came from `scope.ctx.extend()` produces a child of `scope`, not a sibling. After disposal `scopeOf()` returns `undefined` for the disposed context and for every scope that was cascaded away with it.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package separates "where registrations belong" from "what they do". Its only primitives are a Cordis fiber, a counter, and a weak index from context to scope; disposal, nesting, and cascade are Cordis's own fiber semantics, not reimplemented here. That is why `scope.ctx` is enough to scope anything Cordis can scope — an effect, a listener, a service — and why a parent's disposal cannot leave a live child behind.

### Fiber cascade

A scope's fiber is created with `ctx.use({ name: 'scope:<key>', apply() {} })` under the context the caller passed. Children are created under `scope.ctx`, so the fiber tree mirrors the scope tree:

```text
app ctx
└─ scope:root        (root scope)
   ├─ scope:turn-42  (parent: root)
   │  └─ scope:step-1 (parent: turn-42)
   └─ scope:turn-43
```

The scope marks itself disposed from an effect on its own fiber: `fiber.ctx.effect(() => () => this.#markDisposed())`. Explicit `dispose()` and a parent cascade both end up in that callback, which is how a cascaded child reports `disposed: true` and disappears from `scopeOf()` without its own `dispose()` ever being called. Creating a scope on a disposed context is rejected by Cordis itself (`inactive context`), as is registering another effect on a disposed scope's context.

### Activity accounting

`active` is `!disposed && count > 0`, and `count` moves only through `track()`. Nothing scans the fiber for effects or listeners: a registration made directly on `scope.ctx` is cleaned up on disposal but is not counted as activity. `track()` on a disposed scope throws `scope "<key>" has been disposed` instead of silently returning a dead disposer.

### Registry and keys

`ScopeRegistry` holds a `Map<key, Scope>` plus the lazily created root. `create(key, parent)` builds `(parent ?? root()).child(key)` and then registers it. Registration does two things: reject a duplicate key (disposing the just-created candidate first), and subscribe to the scope's own context with an effect that removes the map entry — and only if the entry still points at that scope, so a reused key cannot be deleted by an old scope's cleanup. `list()` sorts the map values by key; `childrenOf()` filters that list by `scope.parent`.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `createScope`, `scopeOf`, `ScopeRegistry`, the context-to-scope weak index, and the `ctx.scopes` augmentation |
| [`src/types.ts`](src/types.ts) | `Scope`: `key`, `ctx`, `parent`, `active`, `disposed`, `child()`, `track()`, `dispose()` |
| [`tests/scope.spec.ts`](tests/scope.spec.ts) | the seventeen behavior contracts: creation, nesting, tracking, cascade, registry queries |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the surrounding mechanics or the design this package follows.

- [`src/index.ts`](src/index.ts) — one implementation class plus three exported functions; the whole mechanism fits in one file.
- [`tests/scope.spec.ts`](tests/scope.spec.ts) — the seventeen behavior contracts, including cascade, context derivation, and duplicate-key rejection.
- [`src/types.ts`](src/types.ts) — the five properties and three methods a scope exposes, and what each one means.

-----

<a id="model-experience"></a>
## Model Experience

This package never touches a model request.

### What the model sees

Nothing. Scopes group registrations; they do not produce messages, prompts, or tool declarations.

### Token effect

None. The package holds no prompt text and counts no tokens.

### KV Cache effect

None. Scopes have no effect on the request prefix or on message ordering.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the contract, not a task backlog.

- **No consumer in this repository.** `scope` is not wired into tools, jobs, MCP, or the agent loop; multi-agent work is paused. It is a library with tests, not an active capability.
- **No scoped registry layers.** DSH's scope also provides `ScopedLayers`/`NamedEntries`; this package only covers lifetime and indexing.
- **No event routing or filtering.** Scopes only decide the lifetime of what is registered on them. There is no "emit to this scope" and no per-scope event channel; listeners registered through `scope.ctx` still observe the global stream while alive.
- **`active` only knows what it was told.** Registrations made directly on `scope.ctx` are disposed correctly but never counted. Long-running work has to bracket itself with `track()` to show up.
- **Keys are registry-local.** `createScope()` scopes are not in the registry at all, so `get()`/`has()`/`list()` cannot find them; only `scopeOf()` can. Two registries can hold the same key.
- **Parentage comes from the context.** There is no re-parenting, detaching, or moving a scope. A scope's parent is whichever scope owned the context it was created under.
- **No upsert.** A duplicate key throws; the newly created scope is disposed, but callers cannot replace an existing scope by key.
- **Disposal is terminal.** After disposal `track()` throws and registering on the disposed context fails with Cordis's `inactive context`. Repeated `dispose()` calls share the same promise.
- **Nothing survives the process.** The registry is in memory; no catalog, export, or restore exists.
- **Async work is not tracked.** A promise that captured `scope.ctx` keeps running after disposal unless it checks the fiber or a signal; `dispose()` only awaits Cordis's fiber teardown.
- **No agent or record awareness.** The package does not know agents; a per-agent domain is just `agent.ctx.child(key)` from the caller's side.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.
- The package has no demo script; `tests/scope.spec.ts` is the executable reference.

The package is deliberately thin: if a behavior is not fiber lifetime, a `track()` count, or a registry query, it does not belong here. The seventeen contract tests are the reference for the behavior described above.

</details>
