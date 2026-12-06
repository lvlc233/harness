/**
 * agent 包的契约测试：惰性服务、投递、注入、状态机、取消、失败与注册表。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { chainOf, createScope, scopeOf } from '@new-harness/scope'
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

/** 最小归属图假服务：与真实服务一样，`link()` 返回摘除这条边的幂等 disposer。 */
class StubRelations {
  links: Array<[AgentId, AgentId]> = []
  #parents = new Map<AgentId, AgentId>()

  link(parent: AgentId, child: AgentId): () => void {
    if (this.#parents.has(child)) throw new Error(`agent "${child}" already has a parent`)
    this.#parents.set(child, parent)
    this.links.push([parent, child])
    let released = false
    return () => {
      if (released) return
      released = true
      this.#parents.delete(child)
      this.links = this.links.filter(([, linked]) => linked !== child)
    }
  }

  parentOf(child: AgentId): AgentId | undefined {
    return this.#parents.get(child)
  }
}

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

async function boot(config: { relations?: StubRelations } = {}): Promise<Booted> {
  const ctx = new Context()
  if (config.relations !== undefined) ctx.provide('agentRelations', config.relations)
  const events: string[] = []
  ctx.on('agent/created', (agent) => events.push(`created:${agent.id}`))
  ctx.on('agent/phase', (agent, previous, next) => events.push(`phase:${agent.id}:${previous}->${next}`))
  ctx.on('agent/inbox', (agent, entry) => events.push(`inbox:${agent.id}:${entry.content}`))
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
  assert.equal(handle.agent.phase, 'idle')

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

test('4) send 进入单条 FIFO，按入队顺序取；状态随唤醒迁移', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('s4') })
  const driver = app.drivers[0]
  const id = handle.agent.id

  handle.send({ content: 'first' })
  handle.send({ content: 'second' })
  handle.send({ content: 'third', source: 'user' })
  await handle.whenIdle()

  assert.deepEqual(
    driver.taken.map((entry) => [entry.content, entry.source]),
    [
      ['first', undefined],
      ['second', undefined],
      ['third', 'user'],
    ],
  )
  assert.deepEqual(app.events, [
    `created:${id}`,
    `phase:${id}:idle->running`,
    `inbox:${id}:first`,
    `inbox:${id}:second`,
    `inbox:${id}:third`,
    `phase:${id}:running->idle`,
  ])
  await handle.dispose()
})

test('5) wake:false 只排队，不唤醒 driver', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('s5') })
  const driver = app.drivers[0]

  handle.send({ content: 'quiet' }, { wake: false })
  await handle.whenIdle()
  await tick()
  assert.equal(handle.agent.phase, 'idle')
  assert.equal(driver.taken.length, 0)

  handle.send({ content: 'loud' })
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
  assert.equal(handle.agent.phase, 'idle')
  assert.equal(driver.taken.length, 0)
  assert.equal(driver.injected.length, 0)

  handle.send({ content: 'go' })
  await handle.whenIdle()
  assert.deepEqual(driver.injected.map((batch) => batch.map((entry) => entry.content)), [['note']])
  await handle.dispose()
})

test('7) idle 时队列非空保持 running，whenIdle 等排空', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('s7') })
  const driver = app.drivers[0]

  handle.send({ content: 'hold' })
  handle.send({ content: 'hold' })
  let settled = false
  const idle = handle.whenIdle().then(() => {
    settled = true
  })

  await waitFor('first hold', () => driver.taken.length === 1)
  assert.equal(handle.agent.phase, 'running')
  driver.release()
  await waitFor('second hold', () => driver.taken.length === 2)
  await tick()
  assert.equal(handle.agent.phase, 'running')
  assert.equal(settled, false)

  driver.release()
  await idle
  assert.equal(handle.agent.phase, 'idle')
  await handle.dispose()
})

test('8) cancel 默认清空队列；keepInbox 保留并保持 running', async () => {
  const app = await boot()
  const first = await app.ctx.agents.create({ id: agentId('s8a') })
  const firstDriver = app.drivers[0]

  first.send({ content: 'hold' })
  await waitFor('first round in flight', () => firstDriver.taken.length === 1)
  first.send({ content: 'drop-1' })
  first.send({ content: 'drop-2' })
  first.cancel({ kind: 'user' })
  assert.deepEqual(firstDriver.cancelled, [{ cause: { kind: 'user' }, keepInbox: false }])
  assert.ok(app.events.includes(`phase:${first.agent.id}:running->stopping`))
  // driver 还在处理已交出的 hold：cancel 立即清空队列，但阶段停在 stopping，
  // 直到 driver 用 idle() 结算这一轮。
  assert.equal(first.agent.phase, 'stopping')

  firstDriver.release()
  await waitFor('driver settles the held round', () => first.agent.phase === 'idle')
  assert.ok(app.events.includes(`phase:${first.agent.id}:stopping->idle`))
  assert.deepEqual(firstDriver.taken.map((entry) => entry.content), ['hold'])
  await first.whenIdle()

  const second = await app.ctx.agents.create({ id: agentId('s8b') })
  const secondDriver = app.drivers[1]
  second.send({ content: 'hold' })
  await waitFor('second agent in flight', () => secondDriver.taken.length === 1)
  second.send({ content: 'keep-me' })
  second.cancel({ kind: 'hook', reason: 'soft' }, { keepInbox: true })
  assert.equal(second.agent.phase, 'running')
  assert.ok(app.events.includes(`phase:${second.agent.id}:stopping->running`))
  secondDriver.release()
  await waitFor('kept input taken', () => secondDriver.taken.length === 2)
  assert.equal(secondDriver.taken[1].content, 'keep-me')
  await tick()
  assert.equal(second.agent.phase, 'idle')

  await first.dispose()
  await second.dispose()
})

test('9) 失败发 agent/error、whenIdle reject，状态回到 idle 且可继续', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('s9') })
  const driver = app.drivers[0]

  handle.send({ content: 'fail' })
  const idle = handle.whenIdle()
  await assert.rejects(idle, /driver exploded/)
  await waitFor('failed round', () => app.events.some((event) => event.startsWith('error:')))
  assert.ok(app.events.includes(`error:${handle.agent.id}:driver exploded`))
  await waitFor('back to idle', () => handle.agent.phase === 'idle')

  handle.send({ content: 'recover' })
  await handle.whenIdle()
  assert.equal(handle.agent.phase, 'idle')
  assert.deepEqual(driver.taken.map((entry) => entry.content), ['fail', 'recover'])
  await handle.dispose()
})

test('10) 生命周期事件按顺序发出且 disposed 只发一次', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('s10') })
  const id = handle.agent.id
  handle.send({ content: 'hello' })
  await handle.whenIdle()
  await handle.dispose()

  assert.deepEqual(app.events, [
    `created:${id}`,
    `phase:${id}:idle->running`,
    `inbox:${id}:hello`,
    `phase:${id}:running->idle`,
    `disposed:${id}`,
  ])
  await handle.dispose()
  assert.equal(app.events.filter((event) => event === `disposed:${id}`).length, 1)
  assert.equal(app.drivers[0].disposed, 1)
})

test('11) 注册表 get/list 一致，dispose 后不可见', async () => {
  const app = await boot()
  const first = await app.ctx.agents.create({ id: agentId('ra') })
  const second = await app.ctx.agents.create({ id: agentId('c1') })

  assert.deepEqual(
    app.ctx.agents.list().map((agent) => agent.id),
    [agentId('ra'), agentId('c1')],
  )
  assert.equal(app.ctx.agents.get(agentId('c1')), second.agent)
  assert.equal(app.ctx.agents.get(agentId('missing')), undefined)

  await second.dispose()
  assert.equal(app.ctx.agents.get(agentId('c1')), undefined)
  assert.deepEqual(app.ctx.agents.list().map((agent) => agent.id), [agentId('ra')])
  await first.dispose()
  assert.deepEqual(app.ctx.agents.list(), [])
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
  assert.throws(() => handle.send({ content: 'x' }), (error: unknown) => {
    assert.ok(error instanceof AgentError)
    assert.equal(error.code, 'AGENT_DISPOSED')
    return true
  })
})

/**
 * 异构 driver：按「一次取两条」的批次推进，不使用 turn/step 概念。
 * 它存在的意义是证伪「agent 队列必须内建推进单元」。
 */
class BatchDriver implements AgentDriver {
  batches: string[][] = []
  metadatas: Array<Record<string, unknown> | undefined> = []
  host!: AgentDriverHost
  #pending: InboxEntry[] = []
  #closed = false

  start(_agent: Agent, host: AgentDriverHost): void {
    this.host = host
    void this.#run()
  }

  async #run(): Promise<void> {
    while (!this.#closed) {
      let entry: InboxEntry
      try {
        entry = await this.host.take()
      } catch {
        return
      }
      this.#pending.push(entry)
      if (this.#pending.length < 2) continue
      this.batches.push(this.#pending.map((pending) => pending.content))
      this.metadatas.push(this.#pending[0]?.metadata)
      this.#pending = []
      this.host.idle()
    }
  }

  cancel(): void {}

  dispose(): void {
    this.#closed = true
  }
}

test('13) 异构 driver：同一队列按批次推进，不需要 turn/step', async () => {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  const driver = new BatchDriver()
  ctx.agents.registerDriver(() => driver)
  const handle = await ctx.agents.create({ id: agentId('batch') })

  handle.send({ content: 'a', metadata: { boundary: 'node-1' } })
  handle.send({ content: 'b' })
  await waitFor('first batch', () => driver.batches.length === 1)
  assert.deepEqual(driver.batches[0], ['a', 'b'])
  assert.deepEqual(driver.metadatas[0], { boundary: 'node-1' })
  await handle.whenIdle()

  // 静默入队 + 唤醒后，同一条队列继续按批次交付，agent 不感知边界语义。
  handle.send({ content: 'c' }, { wake: false })
  await handle.whenIdle()
  assert.equal(driver.batches.length, 1)
  handle.send({ content: 'd' })
  await waitFor('second batch', () => driver.batches.length === 2)
  assert.deepEqual(driver.batches[1], ['c', 'd'])
  await handle.dispose()
})

test('14) 默认创建：agent 持有自己的域，ctx 就是域的 context', async () => {
  const app = await boot()
  const handle = await app.ctx.agents.create({ id: agentId('scoped') })
  assert.equal(handle.agent.scope.key, 'agent:scoped')
  assert.equal(handle.agent.scope.ctx, handle.agent.ctx)
  assert.equal(scopeOf(handle.agent.ctx), handle.agent.scope)
  assert.deepEqual(chainOf(handle.agent.scope), [handle.agent.scope])
  await handle.dispose()
})

test('15) parent：子域嵌在父域下，连归属边，销毁时一并摘除', async () => {
  const relations = new StubRelations()
  const app = await boot({ relations })
  const parent = await app.ctx.agents.create({ id: agentId('p1') })
  const child = await app.ctx.agents.create({ id: agentId('c1'), parent: parent.agent })

  assert.equal(child.agent.scope.ctx.fiber.parent.fiber, parent.agent.scope.ctx.fiber)
  const chain = chainOf(child.agent.scope)
  assert.equal(chain[0], child.agent.scope)
  assert.equal(chain[1], parent.agent.scope)
  assert.deepEqual(relations.links, [[parent.agent.id, child.agent.id]])
  assert.equal(relations.parentOf(child.agent.id), parent.agent.id)

  await child.dispose()
  assert.equal(relations.parentOf(child.agent.id), undefined)
  assert.deepEqual(relations.links, [])
  await parent.dispose()
})

test('16) domain：只挂域、不连归属边', async () => {
  const relations = new StubRelations()
  const app = await boot({ relations })
  const domain = createScope(app.ctx, 'test-domain')
  const handle = await app.ctx.agents.create({ id: agentId('d1'), domain })

  const chain = chainOf(handle.agent.scope)
  assert.equal(chain[0], handle.agent.scope)
  assert.equal(chain[1], domain)
  assert.deepEqual(relations.links, [])
  await handle.dispose()
})

test('17) 没有归属图服务时 parent 照常创建', async () => {
  const app = await boot()
  const parent = await app.ctx.agents.create({ id: agentId('p2') })
  const child = await app.ctx.agents.create({ id: agentId('c2'), parent: parent.agent })

  assert.ok(chainOf(child.agent.scope).includes(parent.agent.scope))
  await child.dispose()
  await parent.dispose()
})

test('18) 归属图拒绝连边时 create 回滚，注册表里没有半成品', async () => {
  const relations = new StubRelations()
  const app = await boot({ relations })
  const parent = await app.ctx.agents.create({ id: agentId('p3') })
  // 先占住目标 id 的父边，让它成为重复父边。
  const release = relations.link(parent.agent.id, agentId('half'))

  await assert.rejects(
    app.ctx.agents.create({ id: agentId('half'), parent: parent.agent }),
    /already has a parent/,
  )
  assert.deepEqual(app.ctx.agents.list().map((agent) => agent.id), [parent.agent.id])
  assert.equal(app.ctx.agents.get(agentId('half')), undefined)

  // 回滚把 fiber 也拆了：同一个 id 释放占位后可以重新创建。
  release()
  const retry = await app.ctx.agents.create({ id: agentId('half'), parent: parent.agent })
  assert.equal(retry.agent.id, agentId('half'))
  await retry.dispose()
  await parent.dispose()
})

test('agent.ctx 是独立 scope，each 能看到现有与新建 agent', async () => {
  const app = await boot()
  const seen: string[] = []
  const off = app.ctx.agents.each((agent) => seen.push(String(agent.id)))
  const handle = await app.ctx.agents.create({ id: agentId('scope-agent') })
  assert.equal(scopeOf(handle.agent.ctx)?.key, 'agent:scope-agent')
  assert.deepEqual(seen, ['scope-agent'])
  await handle.dispose()
  off()
  await app.ctx.fiber.dispose()
})