/**
 * subagent 运行时的契约测试：activation 发布、树深度、child-first 释放、
 * send/interrupt 与销毁后的拒绝。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import type { Agent, AgentDriver, AgentDriverHost, AgentHandle } from '@new-harness/agent'
import AgentRelationRegistry from '@new-harness/agent-relation'
import SubagentRuntime, { SubagentError } from '../src/index.ts'
import type { SubagentProvider } from '../src/index.ts'

/** 空驱动：消费输入后回到 idle。 */
class EchoDriver implements AgentDriver {
  /**
   * @param _agent - 只读视图。
   * @param host - 取输入与上报空闲。
   */
  start(_agent: Agent, host: AgentDriverHost): void {
    void this.#run(host)
  }

  async #run(host: AgentDriverHost): Promise<void> {
    for (;;) {
      try {
        await host.take()
      } catch {
        return
      }
      host.idle()
    }
  }
}

/**
 * 挂载 agents + subagents，并注册一个创建真实子 agent 的测试 provider。
 * @returns context、provider 与子 agent 创建记录。
 */
async function boot() {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(AgentRelationRegistry)
  await ctx.use(SubagentRuntime)
  ctx.agents.registerDriver(() => new EchoDriver())
  const children: AgentHandle[] = []
  const provider: SubagentProvider = {
    name: 'stub',
    async start(request) {
      // 归属边由创建时的 parent 建立：本层不再手工连边。
      const child = await ctx.agents.create({ parent: request.parent })
      children.push(child)
      child.send({ content: request.prompt, source: 'parent' })
      const result = child.whenIdle().then(() => ({
        childId: child.agent.id,
        content: `done:${request.prompt}`,
      }))
      return { child, result }
    },
  }
  ctx.subagents.registerProvider(provider)
  return { ctx, provider, children }
}

/** 等条件成立，超时即失败。 */
async function waitFor(label: string, predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

async function assertCode(action: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof SubagentError)
    assert.equal(error.code, code)
    return true
  })
}

test('1) 启动 activation：树、深度、结果', async () => {
  const { ctx } = await boot()
  const parent = await ctx.agents.create({})
  const activation = await ctx.subagents.startActivation({ parent: parent.agent, prompt: 'research' })

  assert.equal(ctx.subagents.childrenOf(parent.agent.id).length, 1)
  assert.equal(ctx.subagents.activationOf(activation.childId)?.id, activation.id)
  assert.equal(activation.depth, 1)
  assert.equal(ctx.subagents.depthOf(activation.childId), 1)
  assert.equal(activation.name, String(activation.childId))
  assert.deepEqual(await activation.result, {
    childId: activation.childId,
    content: 'done:research',
  })
  await activation.dispose()
  assert.equal(ctx.subagents.activationOf(activation.childId), undefined)
  await parent.dispose()
})

test('2) 多层级：子可以作为父，深度限制生效', async () => {
  const { ctx, children } = await boot()
  const root = await ctx.agents.create({})
  const first = await ctx.subagents.startActivation({ parent: root.agent, prompt: 'one', maxDepth: 2 })
  const firstChild = children.find((handle) => handle.agent.id === first.childId)
  assert.ok(firstChild)
  const second = await ctx.subagents.startActivation({ parent: firstChild.agent, prompt: 'two', maxDepth: 2 })
  assert.equal(second.depth, 2)

  const secondChild = children.find((handle) => handle.agent.id === second.childId)
  assert.ok(secondChild)
  await assertCode(
    () => ctx.subagents.startActivation({ parent: secondChild.agent, prompt: 'three', maxDepth: 2 }),
    'SUBAGENT_DEPTH_EXCEEDED',
  )
  await second.dispose()
  await first.dispose()
  await root.dispose()
})
test('3) 重复子 agent 被拒绝', async () => {
  const { ctx } = await boot()
  const parent = await ctx.agents.create({})
  let shared: AgentHandle | undefined
  ctx.subagents.registerProvider({
    name: 'shared',
    async start(request) {
      shared ??= await ctx.agents.create({ parent: request.parent })
      return { child: shared, result: Promise.resolve({ childId: shared.agent.id, content: 'x' }) }
    },
  })
  const first = await ctx.subagents.startActivation({ parent: parent.agent, prompt: 'a', provider: 'shared' })
  await assertCode(
    () => ctx.subagents.startActivation({ parent: parent.agent, prompt: 'b', provider: 'shared' }),
    'SUBAGENT_DUPLICATE_CHILD',
  )
  await first.dispose()
  await parent.dispose()
})

test('4) 父被销毁时后代 child-first 释放', async () => {
  const { ctx, children } = await boot()
  const root = await ctx.agents.create({})
  const first = await ctx.subagents.startActivation({ parent: root.agent, prompt: 'one' })
  // 用子 agent 的 handle 作为第二层的父。
  const childHandle = children.find((handle) => handle.agent.id === first.childId)
  assert.ok(childHandle)
  const second = await ctx.subagents.startActivation({ parent: childHandle.agent, prompt: 'two' })
  assert.equal(second.depth, 2)

  const stopped: string[] = []
  ctx.on('subagent/stopped', (activation) => stopped.push(String(activation.id)))
  await root.dispose()
  await waitFor('descendants stopped', () => stopped.length === 2)
  assert.deepEqual(stopped, [String(second.id), String(first.id)])
})

test('5) dispose 后 send/interrupt 被拒绝', async () => {
  const { ctx } = await boot()
  const parent = await ctx.agents.create({})
  const activation = await ctx.subagents.startActivation({ parent: parent.agent, prompt: 'x' })
  await activation.dispose()
  assert.throws(
    () => activation.send('again'),
    (error: unknown) => error instanceof SubagentError && error.code === 'SUBAGENT_DISPOSED',
  )
  assert.throws(
    () => activation.interrupt(),
    (error: unknown) => error instanceof SubagentError && error.code === 'SUBAGENT_DISPOSED',
  )
  await parent.dispose()
})
