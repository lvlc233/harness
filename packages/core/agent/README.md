---
description: "The `AgentRegistry` service behind `ctx.agents`: live registry, `AgentHandle`, inbox queues, per-agent fiber context, and `agent/*` events for code that creates, drives, and observes agents."
kind: "package-reference"
---

# @harness/agent

English | [中文](README.zh.md)

## Summary

`@harness/agent` provides `ctx.agents` — an `AgentRegistry` service that creates live agents, hands back an `AgentHandle` for each one, queues input on three inboxes, tracks lifecycle status, and publishes the four `agent/*` events. Mount it when a plugin, UI, or orchestrator needs to create agents, deliver input, observe status, or wait for idle without depending on a loop implementation. The package contains no loop, model calls, tool execution, history storage, or persistence: a driver owns all of that, and this package only queues, tracks, and publishes. Mounting the service starts nothing; until a driver factory is registered, `create()` rejects with `AGENT_NO_DRIVER`.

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
const handle = await ctx.agents.create({
  id: 'planner',
  driver: { model: 'stub' }, // opaque payload forwarded to the factory
  setup(agentCtx, agent) {
    agentCtx.on('agent/inbox', (target, entry) => {
      if (target.id === agent.id) console.log(entry.kind, entry.content)
    })
  },
})

ctx.agents.get(handle.agent.id) // Agent | undefined
ctx.agents.list()               // readonly Agent[], in creation order
ctx.agents.roots()              // agents whose parent is undefined
```

`id` is caller-owned: omit it and the registry generates `agent-<n>`. The package never models storage or sessions; binding an agent to a record belongs to the loop. `parent` is recorded as given and is not validated. `setup(agentCtx, agent)` runs before the agent appears in `list()` or `roots()`; `agentCtx` is `agent.ctx`, the fiber context created for this agent. `driver` is forwarded unchanged to the registered factory, so one factory can serve several agent configurations. If `setup` or the factory throws, `create()` rejects and no agent stays in the registry.

### Send input from the handle

Three handle methods enqueue input for the driver; `followup()` and `steer()` also wake an idle or failed agent.

```text
handle.followup({ content: 'next turn', source: 'user' })      // nextTurn queue, wakes the driver
handle.steer({ content: 'tighten the step' })                  // nextStep queue, wakes the driver
handle.inject({ content: 'workspace notes', source: 'system' }) // injection queue, no wake

handle.cancel('user-abort')                // drop queued followup/steer, end idle
handle.cancel('soft', { keepInbox: true }) // keep them queued, stay running

await handle.whenIdle()
await handle.dispose()
```

`inject()` never wakes the driver, never changes status, and never resolves a pending `whenIdle()`. Every enqueue emits `agent/inbox` with the stored `InboxEntry` (`kind`, `content`, optional `source`, `at`). After disposal, `followup()`/`steer()`/`inject()` throw an `AgentError` with code `AGENT_DISPOSED`; `cancel()` does nothing, `whenIdle()` resolves, and `dispose()` is a no-op.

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

`take()` resolves the next `followup` or `steer` entry and suspends while both queues are empty; it rejects with `AGENT_DISPOSED` when the agent is disposed. `takeInjected()` drains every queued injection entry and never touches `followup`/`steer`. `host.idle()` returns the agent to `idle` only when the `followup`/`steer` queues are empty; otherwise the agent stays `running`. `host.fail(error)` moves the agent to `failed` and rejects pending `whenIdle()` calls with that error. `host.setStatus(next)` lets a driver set a status directly, and the runtime emits `agent/status` when the value changes; `host.cause` carries the latest `cancel()` cause until a new `followup`/`steer` clears it, and `host.disposed` reports whether the agent has been torn down.

### Wait, cancel, and dispose

`whenIdle()` resolves once the agent is `idle` and also after disposal; while the agent is `failed` it rejects with the error the driver reported. `cancel(cause, options)` tells the driver through `cancel(cause, keepInbox)`, clears queued `followup`/`steer` unless `keepInbox` is true, and finishes in `idle` or `running`. `dispose()` is idempotent: it removes the agent from the registry, drops all queued input, ends a pending `take()`, calls the driver's `dispose()` hook, emits `agent/disposed` once, and disposes the agent's fiber.

### Observe events

All four events are published on the service context with the agent as the first argument:

```text
ctx.on('agent/created', (agent) => {})
ctx.on('agent/status', (agent, previous, next) => {})
ctx.on('agent/inbox', (agent, entry) => {})
ctx.on('agent/disposed', (agent) => {})
```

Every listener sees every agent, so filter on `agent`, or register through `agent.ctx` (available in `setup`) so the listener unwinds with that agent's fiber. The lifecycle of an ordinary agent emits `created`, `idle -> running`, one `inbox` per entry, `running -> idle`, and finally `disposed`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package separates contract from execution. `AgentRegistry` is a Cordis service that owns the registry, the three queues, the status value, the event stream, and one fiber per agent. The driver owns whatever actually happens — the loop, the model call, tools, history. Consumers depend on `@harness/agent` plus a driver package, never the reverse. Two mechanisms keep the seam narrow: a single factory slot whose newest registration wins, and one fiber per agent so that registrations made through `agent.ctx` die with the agent.

### Queues and ordering

Each `InboxKind` has its own queue. `followup` and `steer` share one monotonically increasing sequence number assigned at enqueue, and `take()` returns whichever queue head has the smaller number, so enqueue order is preserved across the two queues. `inject` has no sequence number and is drained separately.

```text
followup -> nextTurn  ┐
steer    -> nextStep  ┴─ take(): smaller seq first
inject   -> injected  ── takeInjected(): the whole queue
```

All three enqueues, including `inject`, emit `agent/inbox`. A pending `take()` is resolved as soon as an entry arrives.

### Status machine

```text
idle      --followup/steer--> running
failed    --followup/steer--> running
running   --host.idle(), empty queues--> idle
running   --host.fail(error)--> failed
running   --cancel(cause)--> cancelling --> idle | running
```

`idle` and `failed` both accept new input; the status change is emitted only when the value actually changes. `host.idle()` is a request, not a command: with `followup`/`steer` still queued the agent stays `running`, and `whenIdle()` does not settle. `cancel()` on an idle agent emits no status event but still calls the driver's optional `cancel` hook. A `cancel()` while status is already `cancelling` is ignored.

### Fibers and creation

`AgentRegistry.create()` allocates `agent-<n>` from a per-registry counter, then creates a fiber with `ctx.use({ name: 'agent:<id>', apply() {} })` and uses `fiber.ctx` as `agent.ctx`. The order is: allocate the fiber, run `setup`, call the factory, add the agent to the registry, emit `agent/created`, and start the driver. A synchronous throw from `setup` or from the factory happens before publication, so rolling the fiber back leaves the registry untouched; a synchronous throw from `driver.start()` happens after publication, so the rollback is a full disposal. A rejected `driver.start()` promise moves the agent to `failed` instead. One registry entry per agent is removed by the disposal callback, and the fiber is disposed last, so effects and listeners registered through `agent.ctx` unwind.

### Cancel semantics

`cancel(cause, { keepInbox })` stores the cause on the host, puts the status into `cancelling` when the agent was not idle, and calls the driver's optional `cancel(cause, keepInbox)`. It does not wait for an asynchronous driver cancel: the status settles as soon as `cancel()` returns, and a rejected cancel promise moves the agent to `failed`. With the default `keepInbox: false`, the `followup` and `steer` queues are cleared and the agent ends `idle`; with `keepInbox: true`, queued entries survive and, while any remain, the agent returns to `running` so `whenIdle()` keeps waiting for the drain. The injection queue is never cleared by `cancel()`.

### Dispose

`dispose()` is idempotent and shares one promise across callers. It marks the agent disposed, removes it from the registry, clears all three queues, rejects pending `take()` calls with `AGENT_DISPOSED`, resolves pending `whenIdle()` calls, calls the driver's `dispose()` hook, emits `agent/disposed` once, and finally disposes the fiber. Disposal does not emit a status event.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `AgentRegistry` service: driver registration, creation transaction, registry queries, `ctx.agents` augmentation, default export |
| [`src/types.ts`](src/types.ts) | `AgentStatus`, inbox vocabulary, `Agent`, `AgentHandle`, `AgentOptions`, `AgentError` |
| [`src/runtime-types.ts`](src/runtime-types.ts) | `AgentDriver`, `AgentDriverHost`, and the `agent/*` event declarations |
| [`src/internal.ts`](src/internal.ts) | `AgentRuntime`: queues, sequence, status machine, fibers, and disposal |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the surrounding mechanics or the design this package follows.

- [`src/internal.ts`](src/internal.ts) — the queues, status transitions, and per-agent fiber in one file.
- [`tests/agent.spec.ts`](tests/agent.spec.ts) — the ten behavior contracts: ordering, status events, cancel semantics, and disposal.
- [DSH reference implementation](../../../../deepseek-harness/packages/core/agent/README.md) — the package layout and README structure this package follows.

-----

<a id="model-experience"></a>
## Model Experience

This package produces no model requests. What the model sees is decided by the loop, not by this package.

### What the model sees

Nothing directly. `followup`, `steer`, and `inject` hand strings to the driver and record `kind`, `content`, optional `source`, and `at`; whether an entry becomes history, a system prompt, a tool result, or is dropped is entirely the driver's decision. The package has no message format, no provider, and no model selection.

### Token effect

None measured or produced here. The package does not count, truncate, or send tokens. Token cost depends on what the driver does with the entries.

### KV Cache effect

None. This package holds no prompt prefix, no message history, and no cache state. Any cache behavior belongs to the loop and the provider behind it.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the contract, not a task backlog.

- **Events are service-global.** `agent/*` is emitted on the service context with the agent as a parameter; there is no per-agent event channel. Filter on the agent argument, or register through `agent.ctx`, whose listener lifetime follows that agent's fiber but which still observes the global stream while alive.
- **`parent` is recorded, not validated.** A parent may be missing, already disposed, or belong to another registry. `roots()` is only a filter; no tree operation, cascade, or ownership check exists.
- **One driver factory slot per registry.** The last registered factory wins, and `options.driver` is an opaque payload passed to that factory — not a way to select among drivers.
- **`cancel()` leaves the injection queue alone.** Only `followup`/`steer` are cleared by default. Injected entries stay until the driver drains them or the agent is disposed.
- **No history or persistence.** Queues live in memory; disposal drops pending entries, and nothing about an agent survives a restart or can be replayed.
- **No loop, tools, permissions, or sandbox.** The package is a contract and a registry; execution lives in the driver.
- **A rejected `whenIdle()` does not restart the driver.** After `failed`, a new `followup`/`steer` reports `running`, but nothing restarts a driver that stopped taking input; recovery is the driver's job.
- **No backpressure.** The three queues are unbounded, and the handle methods are synchronous and return `void`.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.
- `npx tsx tmp/agent-demo.ts` — prints the event timeline and asserts it.

The package is the contract layer of the rebuild. The loop, model calls, tools, and history belong to separate packages planned on top of this contract; this package stays usable without them, and its ten contract tests are the reference for the behavior described above.

</details>
