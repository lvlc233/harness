/**
 * agent 事件的域过滤契约：祖先可见、兄弟不可见、无域监听者全局可见，
 * 以及监听器随 agent 的域一起撤销。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { Context } from 'cordis'
import AgentRegistry from '../src/index.ts'
import type { Agent, AgentDriver, AgentDriverHost, AgentId } from '../src/index.ts'

const agentId = (raw: string): AgentId => brandString<AgentId>(raw)

/** 取一条、结算一条的 driver：只用来推动 phase 与 inbox 事件。 */
class EchoDriver implements AgentDriver {
  host!: AgentDriverHost
  #closed = false

  start(_agent: Agent, host: AgentDriverHost): void {
    this.host = host
    void this.#loop()
  }

  async #loop(): Promise<void> {
    while (!this.#closed) {
      try {
        await this.host.take()
      } catch {
        return
      }
      this.host.idle()
    }
  }

  dispose(): void {
    this.#closed = true
  }
}

async function boot(): Promise<Context> {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  ctx.agents.registerDriver(() => new EchoDriver())
  return ctx
}

test('1) 父 agent 的 ctx 收到子 agent 的 agent/phase', async () => {
  const ctx = await boot()
  const parent = await ctx.agents.create({ id: agentId('p1') })
  const seen: string[] = []
  parent.agent.ctx.on('agent/phase', (agent, previous, next) => {
    seen.push(`${agent.id}:${previous}->${next}`)
  })

  const child = await ctx.agents.create({ id: agentId('c1'), parent: parent.agent })
  child.send({ content: 'hello' })
  await child.whenIdle()

  assert.deepEqual(seen, ['c1:idle->running', 'c1:running->idle'])
  await child.dispose()
  await parent.dispose()
})

test('2) 兄弟 agent 的 ctx 收不到；自身事件照常收到', async () => {
  const ctx = await boot()
  const parent = await ctx.agents.create({ id: agentId('p2') })
  const left = await ctx.agents.create({ id: agentId('left'), parent: parent.agent })
  const right = await ctx.agents.create({ id: agentId('right'), parent: parent.agent })

  const leftSeen: string[] = []
  left.agent.ctx.on('agent/phase', (agent, previous, next) => {
    leftSeen.push(`${agent.id}:${previous}->${next}`)
  })

  right.send({ content: 'hello' })
  await right.whenIdle()
  assert.deepEqual(leftSeen, [])

  left.send({ content: 'self' })
  await left.whenIdle()
  assert.deepEqual(leftSeen, ['left:idle->running', 'left:running->idle'])

  await right.dispose()
  await left.dispose()
  await parent.dispose()
})

test('3) 无域的 app ctx 收到所有 agent 的事件', async () => {
  const ctx = await boot()
  const seen: string[] = []
  ctx.on('agent/created', (agent) => seen.push(`created:${agent.id}`))
  ctx.on('agent/phase', (agent, previous, next) => {
    seen.push(`phase:${agent.id}:${previous}->${next}`)
  })
  ctx.on('agent/inbox', (agent, entry) => seen.push(`inbox:${agent.id}:${entry.content}`))
  ctx.on('agent/disposed', (agent) => seen.push(`disposed:${agent.id}`))

  const parent = await ctx.agents.create({ id: agentId('p3') })
  const child = await ctx.agents.create({ id: agentId('c3'), parent: parent.agent })
  child.send({ content: 'hello' })
  await child.whenIdle()
  await child.dispose()

  assert.deepEqual(seen, [
    'created:p3',
    'created:c3',
    'phase:c3:idle->running',
    'inbox:c3:hello',
    'phase:c3:running->idle',
    'disposed:c3',
  ])
  await parent.dispose()
})

test('4) 监听器随 agent 的域撤销，拆除后不再被调用', async () => {
  const ctx = await boot()
  const handle = await ctx.agents.create({ id: agentId('gone') })
  const seen: string[] = []
  handle.agent.ctx.on('agent/inbox', (_agent, entry) => seen.push(entry.content))

  handle.send({ content: 'before' })
  await handle.whenIdle()
  assert.deepEqual(seen, ['before'])

  await handle.dispose()
  ctx.emit('agent/inbox', handle.agent, { content: 'after', at: Date.now() })
  assert.deepEqual(seen, ['before'])
})
