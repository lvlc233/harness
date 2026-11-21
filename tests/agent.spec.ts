/**
 * Behavior contracts 1-10 of the agent layer, exercised through its public
 * entry point (`AgentRegistry` service) with a scripted stub driver.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { AgentError, AgentRegistry } from '../src/agent/index.ts'
import type {
  Agent,
  AgentDriver,
  AgentDriverHost,
  AgentOptions,
  InboxEntry,
} from '../src/agent/index.ts'

/** Driver used by the tests: takes input, can hold a round, mirrors commands. */
class StubDriver implements AgentDriver {
  taken: InboxEntry[] = []
  injected: InboxEntry[][] = []
  cancelled: Array<{ cause: unknown; keepInbox: boolean }> = []
  disposed = 0
  host!: AgentDriverHost
  agent!: Agent
  #gates: Array<() => void> = []
  #closed = false

  start(agent: Agent, host: AgentDriverHost): void {
    this.agent = agent
    this.host = host
    void this.#loop()
  }

  async #loop(): Promise<void> {
    while (!this.#closed) {
      let entry: InboxEntry
      try {
        entry = await this.host.take()
      } catch {
        return
      }
      this.taken.push(entry)
      const injected = this.host.takeInjected()
      if (injected.length > 0) this.injected.push(injected)
      if (entry.content === 'fail') {
        this.host.fail(new Error('driver exploded'))
        continue
      }
      if (entry.content === 'hold') {
        await new Promise<void>((resolve) => this.#gates.push(resolve))
      }
      this.host.idle()
    }
  }

  /** Finish the round currently held by a 'hold' entry. */
  release(): void {
    this.#gates.shift()?.()
  }

  cancel(cause: unknown, keepInbox: boolean): void {
    this.cancelled.push({ cause, keepInbox })
  }

  dispose(): void {
    this.disposed += 1
    this.#closed = true
    for (const gate of this.#gates.splice(0)) gate()
  }
}

interface Booted {
  ctx: Context
  agents: AgentRegistry
  events: string[]
  drivers: StubDriver[]
  options: AgentOptions[]
  unregister(): void
}

async function boot(): Promise<Booted> {
  const ctx = new Context()
  const events: string[] = []
  ctx.on('agent/created', (agent) => events.push(`created:${agent.id}`))
  ctx.on('agent/status', (agent, previous, next) => {
    events.push(`status:${agent.id}:${previous}->${next}`)
  })
  ctx.on('agent/inbox', (agent, entry) => {
    events.push(`inbox:${agent.id}:${entry.kind}:${entry.content}`)
  })
  ctx.on('agent/disposed', (agent) => events.push(`disposed:${agent.id}`))
  await ctx.use(AgentRegistry)

  const drivers: StubDriver[] = []
  const options: AgentOptions[] = []
  const unregister = ctx.agents.registerDriver((value) => {
    options.push(value)
    const driver = new StubDriver()
    drivers.push(driver)
    return driver
  })
  return { ctx, agents: ctx.agents, events, drivers, options, unregister }
}

async function waitFor(label: string, predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

test('1) no driver: create() rejects with AGENT_NO_DRIVER', async () => {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await assert.rejects(ctx.agents.create({ sessionId: 's0' }), (error: unknown) => {
    assert.ok(error instanceof AgentError)
    assert.equal(error.code, 'AGENT_NO_DRIVER')
    return true
  })
  assert.deepEqual(ctx.agents.list(), [])

  const drivers: StubDriver[] = []
  const options: AgentOptions[] = []
  const unregister = ctx.agents.registerDriver((value) => {
    options.push(value)
    const driver = new StubDriver()
    drivers.push(driver)
    return driver
  })
  const handle = await ctx.agents.create({ sessionId: 's0', driver: { model: 'stub' } })
  assert.equal(drivers.length, 1)
  assert.equal(options.length, 1)
  assert.equal(options[0].sessionId, 's0')
  assert.deepEqual(options[0].driver, { model: 'stub' })
  assert.equal(handle.agent.status, 'idle')

  unregister()
  await assert.rejects(ctx.agents.create({ sessionId: 's1' }), /no agent driver registered/)

  const thrower = ctx.agents.registerDriver(() => {
    throw new Error('factory blew up')
  })
  await assert.rejects(ctx.agents.create({ sessionId: 's2' }), /factory blew up/)
  assert.deepEqual(
    ctx.agents.list().map((agent) => agent.id),
    [handle.agent.id],
    'a failed create() must not leave a registered agent',
  )
  thrower()
  await handle.dispose()
})

test('2) each agent owns a fiber context; dispose tears it down', async () => {
  const app = await boot()
  const first = await app.agents.create({ sessionId: 's1' })
  const second = await app.agents.create({ sessionId: 's2' })
  assert.notEqual(first.agent.ctx, second.agent.ctx)
  assert.equal(first.agent.ctx.fiber.ctx, first.agent.ctx)

  let cleaned = 0
  first.agent.ctx.effect(() => () => {
    cleaned += 1
  }, 'test cleanup')
  let heard = 0
  first.agent.ctx.on('agent/inbox', () => {
    heard += 1
  })

  await first.dispose()
  assert.equal(cleaned, 1)
  assert.deepEqual(app.agents.get(first.agent.id), undefined)
  assert.deepEqual(app.agents.list().map((agent) => agent.id), [second.agent.id])
  assert.throws(() => first.agent.ctx.effect(() => () => {}), /inactive context/)

  second.followup({ content: 'ping' })
  await second.whenIdle()
  assert.equal(heard, 0, 'listener of a disposed agent must not fire')

  await second.dispose()
})

test('3) setup runs before the agent is published', async () => {
  const app = await boot()
  let visibleDuringSetup: readonly Agent[] = []
  let statusDuringSetup: string | undefined
  const setupHeard: string[] = []

  const handle = await app.agents.create({
    sessionId: 's3',
    async setup(agentCtx, agent) {
      visibleDuringSetup = app.agents.list()
      statusDuringSetup = agent.status
      assert.equal(agentCtx, agent.ctx, 'setup receives the agent fiber context')
      agentCtx.on('agent/inbox', (target, entry) => {
        setupHeard.push(`${target.id}:${entry.kind}`)
      })
      await new Promise((resolve) => setTimeout(resolve, 5))
    },
  })

  assert.deepEqual(visibleDuringSetup, [])
  assert.equal(statusDuringSetup, 'idle')
  assert.deepEqual(
    app.agents.list().map((agent) => agent.id),
    [handle.agent.id],
  )

  handle.followup({ content: 'hello' })
  await handle.whenIdle()
  assert.deepEqual(setupHeard, [`${handle.agent.id}:followup`])
  assert.ok(app.events.includes(`created:${handle.agent.id}`))
  await handle.dispose()
})

test('4) followup/steer enqueue, wake the driver, and are taken in order', async () => {
  const app = await boot()
  const handle = await app.agents.create({ sessionId: 's4' })
  const driver = app.drivers[0]
  const id = handle.agent.id

  handle.followup({ content: 'turn-1' })
  handle.steer({ content: 'step-1' })
  handle.followup({ content: 'turn-2', source: 'user' })
  await handle.whenIdle()

  assert.deepEqual(
    driver.taken.map((entry) => [entry.kind, entry.content, entry.source]),
    [
      ['followup', 'turn-1', undefined],
      ['steer', 'step-1', undefined],
      ['followup', 'turn-2', 'user'],
    ],
  )
  assert.deepEqual(app.events, [
    `created:${id}`,
    `status:${id}:idle->running`,
    `inbox:${id}:followup:turn-1`,
    `inbox:${id}:steer:step-1`,
    `inbox:${id}:followup:turn-2`,
    `status:${id}:running->idle`,
  ])
  await handle.dispose()
})

test('5) inject queues without waking the driver, status or whenIdle', async () => {
  const app = await boot()
  const handle = await app.agents.create({ sessionId: 's5' })
  const driver = app.drivers[0]

  handle.inject({ content: 'note', source: 'system' })
  await handle.whenIdle()
  await tick()
  assert.equal(handle.agent.status, 'idle')
  assert.equal(driver.taken.length, 0, 'inject must not resolve take()')
  assert.equal(driver.injected.length, 0)

  handle.followup({ content: 'go' })
  await handle.whenIdle()
  assert.deepEqual(
    driver.taken.map((entry) => entry.content),
    ['go'],
  )
  assert.deepEqual(
    driver.injected.map((batch) => batch.map((entry) => [entry.kind, entry.content])),
    [[['inject', 'note']]],
  )
  assert.ok(app.events.includes(`inbox:${handle.agent.id}:inject:note`))
  await handle.dispose()
})

test('6) idle() with queued input keeps running; whenIdle waits for the drain', async () => {
  const app = await boot()
  const handle = await app.agents.create({ sessionId: 's6' })
  const driver = app.drivers[0]

  handle.followup({ content: 'hold' })
  handle.followup({ content: 'hold' })
  let settled = false
  const idle = handle.whenIdle().then(() => {
    settled = true
  })

  await waitFor('first hold', () => driver.taken.length === 1)
  assert.equal(handle.agent.status, 'running')
  driver.release()
  await waitFor('second hold', () => driver.taken.length === 2)
  await tick()
  assert.equal(handle.agent.status, 'running')
  assert.equal(settled, false)

  driver.release()
  await idle
  assert.equal(handle.agent.status, 'idle')
  assert.equal(settled, true)
  assert.deepEqual(
    driver.taken.map((entry) => entry.content),
    ['hold', 'hold'],
  )
  await handle.dispose()
})

test('7) cancel clears both queues by default, keepInbox preserves them', async () => {
  const app = await boot()
  const first = await app.agents.create({ sessionId: 's7a' })
  const firstDriver = app.drivers[0]

  first.followup({ content: 'hold' })
  await waitFor('first round in flight', () => firstDriver.taken.length === 1)
  first.followup({ content: 'drop-1' })
  first.steer({ content: 'drop-2' })
  first.cancel('user-abort')
  assert.deepEqual(firstDriver.cancelled, [{ cause: 'user-abort', keepInbox: false }])
  assert.equal(first.agent.status, 'idle')
  assert.ok(app.events.includes(`status:${first.agent.id}:running->cancelling`))
  assert.ok(app.events.includes(`status:${first.agent.id}:cancelling->idle`))

  firstDriver.release()
  await tick()
  assert.deepEqual(
    firstDriver.taken.map((entry) => entry.content),
    ['hold'],
    'dropped input must never reach the driver',
  )
  assert.equal(firstDriver.host.cause, 'user-abort', 'host exposes the cancel cause')
  first.followup({ content: 'fresh' })
  assert.equal(firstDriver.host.cause, undefined, 'a new round clears the stale cause')
  await first.whenIdle()

  const second = await app.agents.create({ sessionId: 's7b' })
  const secondDriver = app.drivers[1]
  second.followup({ content: 'hold' })
  await waitFor('second agent in flight', () => secondDriver.taken.length === 1)
  second.followup({ content: 'keep-me' })
  second.cancel('soft', { keepInbox: true })
  assert.deepEqual(secondDriver.cancelled, [{ cause: 'soft', keepInbox: true }])
  assert.equal(
    second.agent.status,
    'running',
    'kept input keeps the agent running after a keepInbox cancel',
  )
  assert.ok(app.events.includes(`status:${second.agent.id}:cancelling->running`))

  let settled = false
  const keptIdle = second.whenIdle().then(() => {
    settled = true
  })
  await tick()
  assert.equal(settled, false, 'whenIdle must not resolve while kept input is queued')

  secondDriver.release()
  await waitFor('kept input taken', () => secondDriver.taken.length === 2)
  assert.equal(secondDriver.taken[1].content, 'keep-me')
  await keptIdle
  assert.equal(settled, true)
  assert.equal(second.agent.status, 'idle')

  // cancel while idle is a legal call: no status event, driver still told
  const eventCount = app.events.length
  second.cancel('again')
  assert.deepEqual(secondDriver.cancelled.at(-1), { cause: 'again', keepInbox: false })
  assert.equal(app.events.length, eventCount)
  assert.equal(second.agent.status, 'idle')

  await first.dispose()
  await second.dispose()
})

test('8) host.fail rejects whenIdle and a later followup recovers', async () => {
  const app = await boot()
  const handle = await app.agents.create({ sessionId: 's8' })
  const driver = app.drivers[0]

  handle.followup({ content: 'fail' })
  await waitFor('failed status', () => handle.agent.status === 'failed')
  await assert.rejects(handle.whenIdle(), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, 'driver exploded')
    return true
  })

  handle.followup({ content: 'recover' })
  assert.equal(handle.agent.status, 'running')
  await handle.whenIdle()
  assert.equal(handle.agent.status, 'idle')
  assert.deepEqual(
    driver.taken.map((entry) => entry.content),
    ['fail', 'recover'],
  )
  assert.ok(app.events.includes(`status:${handle.agent.id}:running->failed`))
  assert.ok(app.events.includes(`status:${handle.agent.id}:failed->running`))
  await handle.dispose()
})

test('9) lifecycle events fire once, in order', async () => {
  const app = await boot()
  const handle = await app.agents.create({ sessionId: 's9' })
  const id = handle.agent.id
  handle.followup({ content: 'hello' })
  await handle.whenIdle()
  await handle.dispose()

  assert.deepEqual(app.events, [
    `created:${id}`,
    `status:${id}:idle->running`,
    `inbox:${id}:followup:hello`,
    `status:${id}:running->idle`,
    `disposed:${id}`,
  ])
  await handle.dispose()
  assert.equal(app.events.filter((event) => event === `disposed:${id}`).length, 1)
  assert.equal(app.drivers[0].disposed, 1)
})

test('10) registry: get/list/roots agree and drop disposed agents', async () => {
  const app = await boot()
  const rootA = await app.agents.create({ sessionId: 'ra' })
  const child = await app.agents.create({ sessionId: 'c1', parent: rootA.agent.id })
  const rootB = await app.agents.create({ sessionId: 'rb' })

  assert.deepEqual(
    app.agents.list().map((agent) => agent.id),
    [rootA.agent.id, child.agent.id, rootB.agent.id],
  )
  assert.deepEqual(
    app.agents.roots().map((agent) => agent.id),
    [rootA.agent.id, rootB.agent.id],
  )
  assert.equal(app.agents.get(child.agent.id)?.parent, rootA.agent.id)
  assert.equal(app.agents.get('missing'), undefined)

  await child.dispose()
  assert.equal(app.agents.get(child.agent.id), undefined)
  assert.deepEqual(
    app.agents.list().map((agent) => agent.id),
    [rootA.agent.id, rootB.agent.id],
  )

  await rootA.dispose()
  await rootB.dispose()
  assert.deepEqual(app.agents.roots(), [])
  assert.deepEqual(app.agents.list(), [])
})
