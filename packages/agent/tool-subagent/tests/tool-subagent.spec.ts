/**
 * delegate 工具的契约测试：调用方解析、激活执行、结果返回与释放，
 * 以及缺少调用方/调用方不存活时的错误结果。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import type { Agent, AgentDriver, AgentDriverHost } from '@new-harness/agent'
import ToolRegistry from '@new-harness/tools'
import AgentRelationRegistry from '@new-harness/agent-relation'
import SubagentRuntime from '@new-harness/subagent'
import type { SubagentProvider } from '@new-harness/subagent'
import SubagentDelegateTool from '../src/index.ts'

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
 * 挂载 agents + tools + subagents + delegate，并注册测试 provider。
 * @returns context 与父 agent 创建函数。
 */
async function boot() {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(ToolRegistry)
  await ctx.use(AgentRelationRegistry)
  await ctx.use(SubagentRuntime)
  await ctx.use(SubagentDelegateTool)
  ctx.agents.registerDriver(() => new EchoDriver())
  const provider: SubagentProvider = {
    name: 'stub',
    async start(request) {
      const child = await ctx.agents.create({ parent: request.parent })
      child.send({ content: request.prompt, source: 'parent' })
      const result = child.whenIdle().then(() => ({
        childId: child.agent.id,
        content: `done:${request.prompt}`,
      }))
      return { child, result }
    },
  }
  ctx.subagents.registerProvider(provider)
  return ctx
}

test('1) 带 caller 的 delegate 启动子 agent 并返回结果', async () => {
  const ctx = await boot()
  const parent = await ctx.agents.create({})
  const execution = await ctx.tools.execute(
    [{ callId: 'call-1', name: 'delegate', arguments: JSON.stringify({ prompt: 'hi' }) }],
    { agent: parent.agent },
  )
  assert.equal(execution.results[0]?.isError, false)
  assert.equal(execution.results[0]?.content, 'done:hi')
  // 一次性委派在返回前释放 activation。
  assert.deepEqual(ctx.subagents.childrenOf(parent.agent.id), [])
  await parent.dispose()
})

test('2) 没有 caller 或以未知 caller 调用时返回错误结果', async () => {
  const ctx = await boot()
  const missing = await ctx.tools.execute(
    [{ callId: 'call-1', name: 'delegate', arguments: JSON.stringify({ prompt: 'hi' }) }],
  )
  assert.equal(missing.results[0]?.isError, true)
  assert.match(missing.results[0]?.content ?? '', /calling agent/)

  const dead = await ctx.agents.create({})
  await dead.dispose()
  const unknown = await ctx.tools.execute(
    [{ callId: 'call-2', name: 'delegate', arguments: JSON.stringify({ prompt: 'hi' }) }],
    { agent: dead.agent },
  )
  assert.equal(unknown.results[0]?.isError, true)
  assert.match(unknown.results[0]?.content ?? '', /not live/)
})

test('3) prompt 非法时返回错误结果', async () => {
  const ctx = await boot()
  const parent = await ctx.agents.create({})
  const execution = await ctx.tools.execute(
    [{ callId: 'call-1', name: 'delegate', arguments: JSON.stringify({ prompt: '' }) }],
    { agent: parent.agent },
  )
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /non-empty string prompt/)
  await parent.dispose()
})

test('4) 子执行失败时返回 isError', async () => {
  const ctx = await boot()
  ctx.subagents.registerProvider({
    name: 'broken',
    async start(request) {
      const child = await ctx.agents.create({ parent: request.parent })
      return { child, result: Promise.reject(new Error('boom')) }
    },
  })
  const parent = await ctx.agents.create({})
  const execution = await ctx.tools.execute(
    [{ callId: 'call-1', name: 'delegate', arguments: JSON.stringify({ prompt: 'hi', provider: 'broken' }) }],
    { agent: parent.agent },
  )
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /subagent failed/)
  await parent.dispose()
})

test('5) delegate 的 mode 参数透传给 subagent 层；非字符串被拒绝', async () => {
  const ctx = await boot()
  const seen: Array<string | undefined> = []
  ctx.subagents.registerProvider({
    name: 'capture',
    async start(request) {
      seen.push(request.mode)
      const child = await ctx.agents.create({ parent: request.parent })
      child.send({ content: request.prompt, source: 'parent' })
      return {
        child,
        result: child.whenIdle().then(() => ({ childId: child.agent.id, content: `done:${request.prompt}` })),
      }
    },
  })
  const parent = await ctx.agents.create({})
  const passed = await ctx.tools.execute(
    [{
      callId: 'call-1',
      name: 'delegate',
      arguments: JSON.stringify({ prompt: 'hi', provider: 'capture', mode: 'chat' }),
    }],
    { agent: parent.agent },
  )
  assert.equal(passed.results[0]?.isError, false)
  assert.deepEqual(seen, ['chat'])

  const rejected = await ctx.tools.execute(
    [{
      callId: 'call-2',
      name: 'delegate',
      arguments: JSON.stringify({ prompt: 'hi', provider: 'capture', mode: 5 }),
    }],
    { agent: parent.agent },
  )
  assert.equal(rejected.results[0]?.isError, true)
  assert.match(rejected.results[0]?.content ?? '', /non-empty string prompt/)
  await parent.dispose()
})
