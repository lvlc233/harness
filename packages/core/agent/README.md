---
description: "The `AgentRegistry` service behind `ctx.agents`: live registry, `AgentHandle`, one delivery queue plus the injection channel, one scope per agent, and the `agent/*` events for code that creates, drives, and observes agents."
kind: "package-reference"
---

# @new-harness/agent

English | [中文](README.zh.md)

## Summary

`@new-harness/agent` provides `ctx.agents` — an `AgentRegistry` service that creates live agents, hands back an `AgentHandle` for each one, queues input on one delivery FIFO plus a separate injection channel, tracks lifecycle phase, and publishes the five `agent/*` events. Each agent owns a `Scope`: `create({ parent })` mounts that scope under the parent agent's scope and links an ownership edge into the relation graph when that service is mounted, `create({ domain })` mounts it under an existing domain without an edge, and a plain call mounts it under the service context. Mount it when a plugin, UI, or orchestrator needs to create agents, deliver input, observe phase and failures, or wait for idle without depending on a loop implementation. The package contains no loop, model calls, tool execution, history storage, or persistence: a driver owns all of that, and this package only queues, tracks, and publishes. Mounting the service starts nothing; until a driver factory is registered, `create()` rejects with `AGENT_NO_DRIVER`.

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

### Mount the service and register a driver

`AgentRegistry` extends Cordis `Service` and registers itself as `ctx.agents`; it is also the package default export. Mounting the service provides the registry but starts no agent. A driver is registered as a factory that receives the `AgentOptions` of each `create()`. The most recently registered factory is used, and `registerDriver()` returns a function that removes exactly that registration.

```text
import { Context } from 'cordis'
import { AgentRegistry } from './src/index.ts'

const ctx = new Context()
await ctx.use(AgentRegistry) // provides ctx.agents

const unregister = ctx.agents.registerDriver((options) => makeDriver(options))
// ...
unregister()
```

`makeDriver` stands for a factory returning an `AgentDriver`: `start(agent, host)` is required; `cancel(cause, keepInbox)` and `dispose()` are optional hooks. The factory runs once per `create()`, after `setup` and before the agent is published.

### Create and inspect agents

`create()` allocates `agent-<n>`, finishes `setup`, publishes the agent, and returns the handle that owns it.

```text
import { brandString } from '@new-harness/brand'
import { createScope } from '@new-harness/scope'
import type { AgentId } from './src/index.ts'

const harnessScope = createScope(ctx, 'harness')

const handle = await ctx.agents.create({
  id: brandString<AgentId>('planner'), // omit to let the registry allocate agent-<n>
  domain: harnessScope,                // mount in an existing domain, no ownership edge
  driver: { model: 'stub' },           // opaque payload forwarded to the factory
  setup(agentCtx, agent) {
    agentCtx.on('agent/inbox', (observed, entry) => {
      if (observed.id === agent.id) console.log(entry.content, entry.metadata)
    })
  },
})

const child = await ctx.agents.create({ parent: handle.agent }) // nested domain + ownership edge

ctx.agents.get(handle.agent.id) // Agent | undefined
ctx.agents.list()               // readonly Agent[], in creation order
ctx.agents.each((agent) => {})  // existing + future agents; returns a disposer
```

`id` is caller-owned but not a bare string: it is a branded `AgentId` from `@new-harness/brand`, so it is not interchangeable with a record id or any other branded id at the type level. Omit it and the registry generates `agent-<n>`. The package never models storage or sessions; binding an agent to a record belongs to the loop. Every agent carries its own scope: `agent.scope` is a `Scope` from `@new-harness/scope` whose `ctx` is exactly `agent.ctx`, so `scopeOf(agent.ctx) === agent.scope` and `chainOf(agent.scope)` walks from that agent up through the domains it is mounted in. `parent` mounts the new scope under `parent.scope.ctx` and links one `parent → child` edge into `ctx.agentRelations` when that service is mounted; that edge is owned by the new agent's domain, so it disappears with the agent. `domain` mounts it under the given scope without an edge; neither given mounts it under the service context. The registry answers no relation query — no children, ancestors, depth, or tree; those belong to the relation package. `setup(agentCtx, agent)` runs before the agent appears in `list()`; `agentCtx` is `agent.ctx`, the context of `agent.scope`. `driver` is forwarded unchanged to the registered factory, so one factory can serve several agent configurations. If `setup`, the factory, or the relation graph rejects, `create()` rejects, the scope is rolled back, and no agent stays in the registry.

### Send input from the handle

`send(input, options?)` enqueues a user message into one FIFO; `inject(input)` feeds a separate channel that is not part of delivery.

```text
handle.send({ content: 'next input', source: 'user' })              // the delivery queue, wakes the driver
handle.send({ content: 'quiet note' }, { wake: false })              // queued only, no wake
handle.send({ content: 'tagged' }, { metadata: { target: 'step' } }) // opaque metadata for the driver
handle.inject({ content: 'workspace notes', source: 'system' })      // injection channel, never wakes

handle.cancel({ kind: 'user' })                                      // stop, drop the queue, end idle
handle.cancel({ kind: 'hook', reason: 'soft' }, { keepInbox: true }) // keep the queue, stay running

await handle.whenIdle()
await handle.dispose()
```

`wake` defaults to true. With `wake: false` the entry is queued but nothing is woken: a suspended `take()` stays suspended, and the entry reaches the driver only when some later wake arrives. `metadata` is opaque to the agent: it is copied into the entry and forwarded unchanged, so a driver can define its own boundary tags (a loop might read `metadata.target`, a graph driver something else). `inject()` never wakes the driver, never changes phase, never settles `whenIdle()`, and never touches the delivery queue; the driver drains it with `takeInjected()` whenever it chooses, and what it becomes — history, system prompt, or nothing — is the driver's decision. Every `send()` emits `agent/inbox` with the stored `InboxEntry` (`content`, optional `source`, optional `metadata`, `at`); `inject()` emits nothing. After disposal, `send()` and `inject()` throw an `AgentError` with code `AGENT_DISPOSED`; `cancel()` does nothing, `whenIdle()` resolves, and `dispose()` is a no-op.

### Consume input in the driver

The driver reads entries through its host, never from the handle.

```text
for (;;) {
  let entry: InboxEntry
  try {
    entry = await host.take()
  } catch {
    return // the agent was disposed
  }
  const injected = host.takeInjected()
  // run the turn: entry.content plus the injected entries
  host.idle()
}
```

`take()` resolves the next delivery entry in enqueue order, and suspends while the delivery queue is empty — but only a wake hands entries over, so a queue holding nothing but `wake: false` entries keeps `take()` suspended. It rejects with `AGENT_DISPOSED` when the agent is disposed. `takeInjected()` drains the whole injection channel and never touches the delivery queue. `host.idle()` returns the agent to `idle` only when the delivery queue is empty; otherwise the agent stays `running`. `host.fail(error)` publishes `agent/error`, rejects pending `whenIdle()` calls with that error, and puts the agent back in `idle` — failure is an event, not a stage. `host.setPhase(next)` lets a driver set a phase directly, and the runtime emits `agent/phase` when the value changes; `host.cause` carries the latest `cancel()` cause until the next `send()` clears it, and `host.disposed` reports whether the agent has been torn down.

### Wait, cancel, and dispose

`whenIdle()` resolves once the agent is `idle` with no entry still unsettled by the driver, and also after disposal; a failed activity rejects it with the reported error while leaving the agent `idle` and able to take more input. `cancel(cause?, options?)` takes a typed `CancelCause` — `{ kind: 'user' }` when omitted, plus `{ kind: 'parent' }`, `{ kind: 'hook', reason }`, and `{ kind: 'disposed' }` — and passes the same cause and the resolved `keepInbox` flag to the driver's optional `cancel(cause, keepInbox)` hook. By default it drops the delivery queue and the agent ends `idle` after the driver settles; with `keepInbox: true` the queued entries survive and, while any remain, the agent returns to `running`. `dispose()` is idempotent: it removes the agent from the registry, drops queued deliveries and injections, rejects a pending `take()`, settles pending `whenIdle()`, calls the driver's `dispose()` hook, emits `agent/disposed` once, and disposes the agent's fiber.

### Observe events

All five events are dispatched on the service context with the agent as the first argument, and each dispatch is filtered by the emitting agent's scope:

```text
ctx.on('agent/created', (agent) => {})
ctx.on('agent/phase', (agent, previous, next) => {})
ctx.on('agent/inbox', (agent, entry) => {})
ctx.on('agent/error', (agent, error) => {})
ctx.on('agent/disposed', (agent) => {})
```

Listeners registered in a domain receive an event when that domain is the emitting agent's domain or an ancestor of it — so a listener on a parent agent's ctx observes that parent and every descendant agent, while a listener on `agent.ctx` observes only that agent's own subtree. A listener on a sibling agent's ctx receives nothing from the dispatch, and a listener on a descendant's ctx does not receive the ancestor's own events. Listeners registered on the app context belong to no domain and therefore see every agent. The `agent.ctx` registration also unwinds with the agent's fiber, so a disposed agent's listeners stop receiving calls. `agent/phase` fires only on an actual change and carries `previous` and `next`; `agent/error` carries the failure and is never a phase transition — by the time it is emitted the agent is on its way back to `idle`. The lifecycle of an ordinary agent emits `created`, `idle -> running`, one `inbox` per `send()`, `running -> idle`, and finally `disposed`. A cancel from a non-idle phase adds `running -> stopping` and then `stopping -> idle` (or `stopping -> running` with a kept inbox), and a failed activity adds one `error` before the return to `idle`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package separates contract from execution. `AgentRegistry` is a Cordis service that owns the registry, the delivery queue, the injection channel, the phase value, the event stream, and one scope per agent. The driver owns whatever actually happens — turns, steps, joins, model calls, tools, history. Consumers depend on `@new-harness/agent` plus a driver package, never the reverse. Two mechanisms keep the seam narrow: a single factory slot whose newest registration wins, and one scope per agent so that registrations made through `agent.ctx` die with the agent.

### Queue and ordering

There is exactly one delivery queue, FIFO, with no notion of turns or steps. Enqueue order is delivery order; nothing else is attached to a message beyond content, an optional source label, opaque `metadata` the agent never reads, and an enqueue timestamp. Injection is a separate channel with no order coupling to delivery.

```text
send(...)   -> delivery FIFO ── take(): after a wake, in enqueue order
inject(...) -> injected      ── takeInjected(): the whole channel
```

`take()` is gated by one wake flag. Only a `send()` whose `wake` is not `false` sets it; while it is unset, `take()` suspends even when the queue is non-empty. So a `wake: false` send makes the queue non-empty without notifying anyone, and the next waking send flushes suspended takers in enqueue order — which is why a quiet entry is delivered before a loud one enqueued after it. Flushing stops and the flag clears once the queue is empty. Injection never sets the flag and never resolves `take()`.

Deliberately absent: `turn`, `step`, priority, or any other progression unit. Those are driver vocabulary; a loop may interpret `metadata.target`, a batch or graph driver may ignore it entirely.

### Phase machine

```text
idle     --send(wake: true)-------------> running
running  --host.idle(), queue empty-----> idle
running  --host.fail(error)-------------> idle, after agent/error
running  --cancel(cause)----------------> stopping --> idle | running
idle     --cancel(cause)----------------> idle        (no phase event)
```

Three stages exist: `idle`, `running`, `stopping`. Failure is not one of them: `host.fail()` and a rejected `driver.start()` or `driver.cancel()` promise emit `agent/error`, reject pending `whenIdle()` waiters, and put the agent back in `idle`, so the next `send()` works without any reset step. A phase event is emitted only when the value actually changes. `host.idle()` is a request, not a command: with delivery entries still queued the agent stays `running`, and `whenIdle()` does not settle. A `wake: false` send on an idle agent leaves it `idle`. `cancel()` on an idle agent emits no phase event but still calls the driver's optional `cancel` hook; the `stopping` stage is only observable when the cancel starts from a non-idle phase. A `cancel()` while already `stopping` is ignored.

### Scopes and creation

`AgentRegistry.create()` allocates `agent-<n>` from a per-registry counter (branded with `brandString<AgentId>`), resolves the mount point — `parent.scope.ctx` when `parent` is given, otherwise `domain.ctx`, otherwise the service context — and calls `createScope(mount, 'agent:<id>')` from `@new-harness/scope`. The scope's `fiber.ctx` is `agent.ctx`, and `agent.scope` is that scope. The order is: allocate the scope and its fiber, run `setup`, call the factory, link the `parent → child` edge when `parent` was given, add the agent to the registry, emit `agent/created`, and start the driver. Linking registers the graph's release disposer as an effect on the agent's own scope, so the edge is removed when the agent is disposed or when the creation transaction rolls the scope back. A synchronous throw from `setup`, from the factory, or from the relation graph happens before publication, so rolling the scope back leaves the registry untouched. A rejected `driver.start()` promise reports `agent/error` instead, leaving the agent `idle`. One registry entry per agent is removed by the disposal callback, and the fiber is disposed last, so effects and listeners registered through `agent.ctx` unwind — including the edge release. Every `agent/*` publish passes `scopeTarget(agent.scope)` as the dispatch carrier, so the one global event stream delivers each dispatch only to listeners registered in the emitting domain or its ancestors, plus listeners with no domain; there is no second, per-agent event bus.

### Cancel semantics

`cancel(cause, { keepInbox })` stores the cause on the host, puts the phase into `stopping` when the agent was not idle, and calls the driver's optional `cancel(cause, keepInbox)`. The call itself does not block on an asynchronous driver cancel. The phase stays `stopping` while an entry handed to the driver is still unsettled, and returns to `idle` only when the driver reports `idle()` or `fail()`; if nothing is in flight, it drops to `idle` immediately. A rejected cancel promise reports `agent/error` and returns to `idle`. With the default `keepInbox: false`, the delivery queue and the wake flag are cleared and the agent ends `idle` after settlement; with `keepInbox: true`, queued entries survive, the wake flag is set again, and the agent returns to `running` while any remain, so `whenIdle()` keeps waiting for the drain. The injection channel is never cleared by `cancel()`, and a later `send()` clears the stored cause.

### Dispose

`dispose()` is idempotent and shares one promise across callers. It marks the agent disposed, removes it from the registry, clears the delivery queue and the injection channel, rejects pending `take()` calls with `AGENT_DISPOSED`, resolves pending `whenIdle()` calls, calls the driver's `dispose()` hook, emits `agent/disposed` once, and finally disposes the fiber. Disposal does not emit a phase event.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `AgentRegistry` service: driver registration, scope mounting and the ownership edge, creation transaction, registry queries, `ctx.agents` augmentation, default export |
| [`src/types.ts`](src/types.ts) | `AgentId`, `AgentPhase`, `InboxEntry`, `Injection`, `SendOptions`, `CancelCause`, `Agent`, `AgentHandle`, `AgentOptions`, `AgentError` |
| [`src/runtime-types.ts`](src/runtime-types.ts) | `AgentDriver`, `AgentDriverHost`, and the five `agent/*` event declarations |
| [`src/internal.ts`](src/internal.ts) | `AgentRuntime`: queue, wake flag, phase machine, driver host, scope, and disposal |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the surrounding mechanics or the design this package follows.

- [`src/internal.ts`](src/internal.ts) — the queue, wake gating, phase transitions, and per-agent scope in one file.
- [`tests/agent.spec.ts`](tests/agent.spec.ts) — the nineteen behavior contracts: ordering, wake gating, injection, phase events, cancel semantics, failure, disposal, and the scope/ownership options including edge lifetime and creation rollback.
- [`tests/events.spec.ts`](tests/events.spec.ts) — the event-scope contracts: ancestor visibility, sibling exclusion, the no-domain global view, and listener unwinding with the agent's domain.
- [DSH reference implementation](../../../../deepseek-harness/packages/core/agent/README.md) — the package layout and README structure this package follows.

-----

<a id="model-experience"></a>
## Model Experience

This package produces no model requests. What the model sees is decided by the loop, not by this package. Event scope filtering changes which listeners run; it has no model-visible effect.

### What the model sees

No model-visible impact. `send()` hands strings to the driver on the delivery queue; `inject()` hands them over on a separate channel. The package records `content`, optional `source`, optional opaque `metadata`, and `at` for deliveries, and `content`, optional `source`, and `at` for injections; whether an entry becomes history, a system prompt, a tool result, or is dropped is entirely the driver's decision. The package has no message format, no provider, and no model selection.

### Token effect

No model-visible impact. None measured or produced here. The package does not count, truncate, or send tokens. Token cost depends on what the driver does with the entries.

### KV Cache effect

No model-visible impact. This package holds no prompt prefix, no message history, and no cache state. Any cache behavior belongs to the loop and the provider behind it.

<a id="known-limitations"></a>
## Known Limitations

These are current constraints of the contract, not a task backlog.

- **Events follow one direction along the domain chain.** An `agent/*` dispatch reaches the emitting agent's own domain and its ancestors, plus listeners with no domain; it does not reach sibling domains or descendants. A listener on a child domain therefore cannot observe events dispatched by an ancestor on its own, and there is no per-agent event channel to subscribe to. Events still travel the single global event stream: unfiltered emits reach every listener.
- **The relation graph is not owned here.** `create({ parent })` links one `parent → child` edge into `ctx.agentRelations` when that service is mounted and releases it with the agent's scope, but this package answers no relation query: no children, ancestors, depth, or tree. With the service absent no edge is recorded, and creation still succeeds.
- **Disposing a parent does not dispose its children.** Cordis cascades the parent scope's fiber into the child scope's fiber, but the child agent stays in the registry and its driver keeps running until the child is disposed on its own; child-first teardown belongs to whoever owns the children.
- **One driver factory slot per registry.** The last registered factory wins, and `options.driver` is an opaque payload passed to that factory — not a way to select among drivers.
- **`cancel()` leaves the injection channel alone.** Only the delivery queue is cleared by default. Injected entries stay in memory until the driver drains them or the agent is disposed.
- **Failure is only an event.** `agent/error` carries the error and the phase never becomes `failed`. A listener that missed the event cannot read the error back from `Agent`, and there is no retry counter or error history.
- **Disposal is terminal for the handle.** After `dispose()`, `send()` and `inject()` throw `AGENT_DISPOSED`, while `cancel()`, `whenIdle()`, and further `dispose()` calls are quiet no-ops; queued deliveries and injections are dropped and cannot be replayed.
- **No history or persistence.** The queue lives in memory; nothing about an agent survives a restart or can be replayed.
- **No loop, tools, permissions, or sandbox.** The package is a contract and a registry; execution lives in the driver.
- **No backpressure.** The delivery queue and the injection channel are unbounded, and the handle methods are synchronous and return `void`.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.
- `npx tsx tmp/agent-demo.ts` — prints the event timeline and asserts it.

The package is the contract layer of the rebuild. The loop, model calls, tools, and history belong to separate packages planned on top of this contract; this package stays usable without them, and its contract tests under `tests/` are the reference for the behavior described above.

</details>
