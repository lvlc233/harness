/**
 * agent 包的契约测试：惰性服务、投递、注入、状态机、取消、失败与注册表。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { Context } from 'cordis'
import AgentRegistry from '../src/index.ts'
import { AgentError } from '../src/index.ts'
import type {
  Agent,
  AgentDriver,
  AgentDriverHost,
  AgentId,
  AgentOptions,
  InboxEntry,
  Injection,
} from '../src/index.ts'

const agentId = (raw: string): AgentId => brandString<AgentId>(raw)

/** 测试驱动：取输入、可挂起一轮、记录取消与注入。 */
class StubDriver implements AgentDriver {
  taken: InboxEntry[] = []
  injected: Injection[][] = []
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
  events: string[]
  drivers: StubDriver[]
  options: AgentOptions[]
  unregister(): void
}

async function boot(): Promise<Booted> {
  const ctx = new Context()
  const events: string[] = []
  ctx.on('agent/created', (agent) => events.push(`created:${agent.id}`))
  ctx.on('agent/status', (agent, previous, next) => events.push(`status:${agent.id}:${previous}->${next}`))
  ctx.on('agent/inbox', (agent, entry) => events.push(`inbox:${agent.id}:${entry.target}:${entry.content}`))
  ctx.on('agent/error', (agent, error) => events.push(`error:${agent.id}:${(error as Error).message}`))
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
  return { ctx, events, drivers, options, unregister }
}

async function waitFor(label: string, predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

test('1) 没有 driver 时 create 以 AGENT_NO_DRIVER 拒绝', async () => {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await assert.rejects(ctx.agents.create({ id: agentId('s0') }), (error: unknown) => {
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
  const handle = await ctx.agents.create({ id: agentId('s0'), driver: { model: 'stub' } })
  assert.equal(drivers.length, 1)
  assert.equal(options.length, 1)
  assert.equal(options[0].id, agentId('s0'))
  assert.deepEqual(options[0].driver, { model: 'stub' })
  assert.equal(handle.agent.status, 'idle')

  unregister()
  await assert.rejects(ctx.agents.create({ id: agentId('s1') }), /no agent driver registered/)

  const thrower = ctx.agents.registerDriver(() => {
    throw new Error('factory blew up')
  })
  await assert.rejects(ctx.agents.create({ id: agentId('s2') }), /factory blew up/)
  assert.deepEqual(ctx.agents.list().map((agent) => agent.id), [handle.agent.id])
  thrower()
  await handle.dispose()
})

test('2) 每个 agent 一份 fiber context；dispose 拆掉它', async () => {
  const app = await boot()
  const first = await app.ctx.agents.create({ id: agentId('s1') })
  const second = await app.ctx.agents.create({ id: agentId('s2') })
  assert.notEqual(first.agent.ctx, second.agent.ctx)
  assert.equal(first.agent.ctx.fiber.ctx, first.agent.ctx)

  let cleaned = 0
  first.agent.ctx.effect(() => () => {
    cleaned += 1
  }, 'test cleanup')

  await first.dispose()
  assert.equal(cleaned, 1)
  assert.equal(app.ctx.agents.get(agentId('s1')), undefined)
  assert.deepEqual(app.ctx.agents.list().map((agent) => agent.id), [second.agent.id])
  await second.dispose()
})

test('3) setup 在 agent 发布之前运行', async () => {
  const app = await boot()
  let visibleDuringSetup: readonly Agent[] = []
  const handle = await app.ctx.agents.create({
    id: agentId('s3'),
    async setup(agentCtx, agent) {
      visibleDuringSetup = app.ctx.agents.list()
      assert.equal(agentCtx, agent.ctx)
      await new Promise((resolve) => setTimeout(resolve, 5))
    },
  })
  assert.deepEqual(visibleDuringSetup, [])
  assert.deepEqual(app.ctx.agents.list().map((agent) => agent.id), [handle.agent.id])
  await handle.dispose()
})

test('4) send 按 target 排队、按全局入队顺序取；状态随唤醒迁移', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('s4') })
  const driver = app.drivers[0]
  const id = handle.agent.id

  handle.send({ content: 'turn-1' }, 'next-turn')
  handle.send({ content: 'step-1' }, 'next-step')
  handle.send({ content: 'turn-2', source: 'user' }, 'next-turn')
  await handle.whenIdle()

  assert.deepEqual(
    driver.taken.map((entry) => [entry.target, entry.content, entry.source]),
    [
      ['next-turn', 'turn-1', undefined],
      ['next-step', 'step-1', undefined],
      ['next-turn', 'turn-2', 'user'],
    ],
  )
  assert.deepEqual(app.events, [
    `created:${id}`,
    `status:${id}:idle->running`,
    `inbox:${id}:next-turn:turn-1`,
    `inbox:${id}:next-step:step-1`,
    `inbox:${id}:next-turn:turn-2`,
    `status:${id}:running->idle`,
  ])
  await handle.dispose()
})

test('5) wake:false 只排队，不唤醒 driver', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('s5') })
  const driver = app.drivers[0]

  handle.send({ content: 'quiet' }, 'next-turn', { wake: false })
  await handle.whenIdle()
  await tick()
  assert.equal(handle.agent.status, 'idle')
  assert.equal(driver.taken.length, 0)

  handle.send({ content: 'loud' }, 'next-turn')
  await handle.whenIdle()
  assert.deepEqual(driver.taken.map((entry) => entry.content), ['quiet', 'loud'])
  await handle.dispose()
})

test('6) inject 只进注入通道，不唤醒、不改状态', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('s6') })
  const driver = app.drivers[0]

  handle.inject({ content: 'note', source: 'system' })
  await handle.whenIdle()
  await tick()
  assert.equal(handle.agent.status, 'idle')
  assert.equal(driver.taken.length, 0)
  assert.equal(driver.injected.length, 0)

  handle.send({ content: 'go' }, 'next-turn')
  await handle.whenIdle()
  assert.deepEqual(driver.injected.map((batch) => batch.map((entry) => entry.content)), [['note']])
  await handle.dispose()
})

test('7) idle 时队列非空保持 running，whenIdle 等排空', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('s7') })
  const driver = app.drivers[0]

  handle.send({ content: 'hold' }, 'next-turn')
  handle.send({ content: 'hold' }, 'next-turn')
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
  await handle.dispose()
})

test('8) cancel 默认清空队列；keepInbox 保留并保持 running', async () => {
  const app = await boot()
  const first = await app.ctx.agents.create({ id: agentId('s8a') })
  const firstDriver = app.drivers[0]

  first.send({ content: 'hold' }, 'next-turn')
  await waitFor('first round in flight', () => firstDriver.taken.length === 1)
  first.send({ content: 'drop-1' }, 'next-turn')
  first.send({ content: 'drop-2' }, 'next-step')
  first.cancel({ kind: 'user' })
  assert.deepEqual(firstDriver.cancelled, [{ cause: { kind: 'user' }, keepInbox: false }])
  assert.ok(app.events.includes(`status:${first.agent.id}:running->stopping`))
  assert.ok(app.events.includes(`status:${first.agent.id}:stopping->idle`))
  assert.equal(first.agent.status, 'idle')

  firstDriver.release()
  await tick()
  assert.deepEqual(firstDriver.taken.map((entry) => entry.content), ['hold'])
  await first.whenIdle()

  const second = await app.ctx.agents.create({ id: agentId('s8b') })
  const secondDriver = app.drivers[1]
  second.send({ content: 'hold' }, 'next-turn')
  await waitFor('second agent in flight', () => secondDriver.taken.length === 1)
  second.send({ content: 'keep-me' }, 'next-turn')
  second.cancel({ kind: 'hook', reason: 'soft' }, { keepInbox: true })
  assert.equal(second.agent.status, 'running')
  assert.ok(app.events.includes(`status:${second.agent.id}:stopping->running`))
  secondDriver.release()
  await waitFor('kept input taken', () => secondDriver.taken.length === 2)
  assert.equal(secondDriver.taken[1].content, 'keep-me')
  await tick()
  assert.equal(second.agent.status, 'idle')

  await first.dispose()
  await second.dispose()
})

test('9) 失败发 agent/error、whenIdle reject，状态回到 idle 且可继续', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('s9') })
  const driver = app.drivers[0]

  handle.send({ content: 'fail' }, 'next-turn')
  const idle = handle.whenIdle()
  await assert.rejects(idle, /driver exploded/)
  await waitFor('failed round', () => app.events.some((event) => event.startsWith('error:')))
  assert.ok(app.events.includes(`error:${handle.agent.id}:driver exploded`))
  await waitFor('back to idle', () => handle.agent.status === 'idle')

  handle.send({ content: 'recover' }, 'next-turn')
  await handle.whenIdle()
  assert.equal(handle.agent.status, 'idle')
  assert.deepEqual(driver.taken.map((entry) => entry.content), ['fail', 'recover'])
  await handle.dispose()
})

test('10) 生命周期事件按顺序发出且 disposed 只发一次', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('s10') })
  const id = handle.agent.id
  handle.send({ content: 'hello' }, 'next-turn')
  await handle.whenIdle()
  await handle.dispose()

  assert.deepEqual(app.events, [
    `created:${id}`,
    `status:${id}:idle->running`,
    `inbox:${id}:next-turn:hello`,
    `status:${id}:running->idle`,
    `disposed:${id}`,
  ])
  await handle.dispose()
  assert.equal(app.events.filter((event) => event === `disposed:${id}`).length, 1)
  assert.equal(app.drivers[0].disposed, 1)
})

test('11) 注册表 get/list/roots 一致，dispose 后不可见', async () => {
  const app = await boot()
  const rootA = await app.ctx.agents.create({ id: agentId('ra') })
  const child = await app.ctx.agents.create({ id: agentId('c1'), parent: rootA.agent.id })
  const rootB = await app.ctx.agents.create({ id: agentId('rb') })

  assert.deepEqual(
    app.ctx.agents.list().map((agent) => agent.id),
    [agentId('ra'), agentId('c1'), agentId('rb')],
  )
  assert.deepEqual(app.ctx.agents.roots().map((agent) => agent.id), [agentId('ra'), agentId('rb')])
  assert.equal(app.ctx.agents.get(agentId('c1'))?.parent, rootA.agent.id)
  assert.equal(app.ctx.agents.get(agentId('missing')), undefined)

  await child.dispose()
  assert.equal(app.ctx.agents.get(agentId('c1')), undefined)
  assert.deepEqual(
    app.ctx.agents.list().map((agent) => agent.id),
    [agentId('ra'), agentId('rb')],
  )
  await rootA.dispose()
  await rootB.dispose()
  assert.deepEqual(app.ctx.agents.roots(), [])
})

test('12) 重复 id 被拒绝，销毁后的 handle 抛 AGENT_DISPOSED', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('dup') })
  await assert.rejects(app.ctx.agents.create({ id: agentId('dup') }), (error: unknown) => {
    assert.ok(error instanceof AgentError)
    assert.equal(error.code, 'AGENT_DUPLICATE')
    return true
  })

  await handle.dispose()
  assert.throws(() => handle.send({ content: 'x' }, 'next-turn'), (error: unknown) => {
    assert.ok(error instanceof AgentError)
    assert.equal(error.code, 'AGENT_DISPOSED')
    return true
  })
})
