/**
 * loop 的会话 token 预算契约：
 *
 * - 会话累计（跨 step、跨轮）在每次 usage 后累加；超过任一上限时当前轮 failed，
 *   不再发下一步请求或执行工具；已发生的 usage 记在 `assistant/attempt` 里；
 * - 恰好等于上限放行（严格大于才算超限）；没有 usage 时不猜；
 * - 恢复等价场景（used 预先有值）在第一次请求前就被拒绝；
 * - 未设置预算时行为与旧版一致。
 *
 * 模型是注册进 `ctx.llm` 的脚本 provider，不涉及网络；record 在内存里。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RecordStore from '@new-harness/record'
import type { RecordEvent, RecordId } from '@new-harness/record'
import LlmRegistry from '@new-harness/llm'
import type { ChatRequest, StreamEvent } from '@new-harness/llm'
import ContextRegistry from '@new-harness/context'
import ToolRegistry from '@new-harness/tools'
import type { ToolDefinition } from '@new-harness/tools'
import { REACT_MODE } from '@new-harness/mode'
import AgentLoop from '../src/index.ts'
import type { LoopBinding, LoopBudgetState } from '../src/index.ts'

const ROUTE = { provider: 'stub', model: 'stub-1' } as const

/** provider 脚本的一步。 */
type Step = StreamEvent | Error

/** 一个装好 agent/record/llm/tools/loop 的测试应用。 */
interface App {
  readonly ctx: Context
  readonly recordId: RecordId
  readonly errors: string[]
}

/**
 * 按规定的挂载顺序启动一个应用并声明一个回显工具。
 * @returns 应用。
 */
async function boot(): Promise<App> {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(RecordStore)
  await ctx.use(LlmRegistry)
  await ctx.use(ContextRegistry)
  await ctx.use(ToolRegistry)
  await ctx.use(AgentLoop)
  const record = ctx.records.create({ kind: 'memory' })
  const noop: ToolDefinition = {
    name: 'noop',
    description: 'test tool that returns a fixed line',
    parameters: { type: 'object' },
    execute: () => ({ content: 'ok' }),
  }
  ctx.tools.declare(noop)
  const errors: string[] = []
  ctx.on('agent/error', (_agent, error) => {
    errors.push(error instanceof Error ? error.message : String(error))
  })
  return { ctx, recordId: record.id, errors }
}

/**
 * 注册脚本 provider；每次 `stream()` 取走下一段脚本。
 * @param ctx - 已挂 llm 的 context。
 * @param scripts - 每次调用的脚本。
 * @returns 收到的请求，按顺序。
 */
function installLlm(ctx: Context, scripts: Step[][]): ChatRequest[] {
  const requests: ChatRequest[] = []
  const queue = [...scripts]
  ctx.llm.register(ROUTE.provider, () => ({
    async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
      requests.push(request)
      for (const step of queue.shift() ?? []) {
        if (step instanceof Error) throw step
        yield step
      }
    },
  }))
  return requests
}

/**
 * 造一个绑定；预算状态按需给。
 * @param record - record id。
 * @param budget - 可选的预算状态。
 * @returns loop 绑定。
 */
function binding(record: RecordId, budget?: LoopBudgetState): LoopBinding {
  return {
    record,
    route: { provider: ROUTE.provider, model: ROUTE.model },
    mode: REACT_MODE,
    ...(budget === undefined ? {} : { budget }),
  }
}

/**
 * 造一个预算状态。
 * @param limits - 上限。
 * @param used - 已有的累计用量。
 * @returns 预算状态。
 */
function budgetState(
  limits: LoopBudgetState['limits'],
  used: { inputTokens: number; outputTokens: number } = { inputTokens: 0, outputTokens: 0 },
): LoopBudgetState {
  return { ...(limits === undefined ? {} : { limits }), used: { ...used } }
}

/**
 * 读一个 record 的全部事件。
 * @param app - 应用。
 * @returns 事件数组。
 */
function events(app: App): readonly RecordEvent[] {
  return app.ctx.records.get(app.recordId)!.events()
}

/**
 * 取事件负载并放宽成可读的字符串表；测试只读几个已知字段。
 * @param event - record 事件。
 * @returns 事件负载。
 */
function dataOf(event: RecordEvent | undefined): Record<string, unknown> {
  return (event?.data ?? {}) as Record<string, unknown>
}

/**
 * 按类型取 record 事件。
 * @param app - 应用。
 * @param type - 事件类型。
 * @returns 事件数组。
 */
function eventsOfType(app: App, type: string): readonly RecordEvent[] {
  return events(app).filter((event) => event.type === type)
}

/**
 * 摘掉 attempt 上的计时字段，并断言计时契约本身成立。
 *
 * 计时来自真实时钟，值不可预知；`durationMs` 必在且是 ≥0 的整数，`firstTokenMs`
 * 给出时同样是 ≥0 的整数。
 * @param data - `assistant/attempt` 的事件负载。
 * @returns 不含 `firstTokenMs` / `durationMs` 的副本。
 */
function attemptWithoutTiming(data: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...data }
  const firstTokenMs = rest.firstTokenMs
  const durationMs = rest.durationMs
  delete rest.firstTokenMs
  delete rest.durationMs
  assert.equal(typeof durationMs, 'number', 'attempt 必须记 durationMs')
  assert.equal(Number.isInteger(durationMs), true)
  assert.ok((durationMs as number) >= 0)
  if (firstTokenMs !== undefined) {
    assert.equal(Number.isInteger(firstTokenMs), true)
    assert.ok((firstTokenMs as number) >= 0)
  }
  return rest
}

test('1) 会话累计跨 step/跨轮：超限轮 failed、不再请求，已发生 usage 仍记录', async () => {
  const app = await boot()
  const budget = budgetState({ maxTotalTokens: 12 })
  const requests = installLlm(app.ctx, [
    // 第 1 轮 step1：一次工具调用，usage 4/3。
    [
      { type: 'text-delta', text: 'working' },
      { type: 'tool-call', callId: 'c1', name: 'noop', arguments: '{}' },
      { type: 'done', finishReason: 'tool-calls', usage: { inputTokens: 4, outputTokens: 3 } },
    ],
    // 第 1 轮 step2：收尾，usage 2/1；累计 10 ≤ 12，放行。
    [
      { type: 'text-delta', text: 'done' },
      { type: 'done', finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 1 } },
    ],
    // 第 2 轮 step1：usage 3/1；累计 14 > 12，失败。
    [
      { type: 'text-delta', text: 'more' },
      { type: 'done', finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 1 } },
    ],
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId, budget) })

  handle.send({ content: '第一轮' })
  await handle.whenIdle()
  assert.deepEqual(budget.used, { inputTokens: 6, outputTokens: 4 })
  assert.equal(
    dataOf(eventsOfType(app, 'turn/end').at(-1)).outcome,
    'completed',
  )

  handle.send({ content: '第二轮' })
  await assert.rejects(() => handle.whenIdle(), /budget exceeded: total 14\/12/)
  assert.equal(requests.length, 3)
  assert.deepEqual(budget.used, { inputTokens: 9, outputTokens: 5 })
  // 超限这一步的成功调用照常记一条 completed attempt（带 usage），但不写
  // assistant/message、不执行工具；预算错误本身由这一轮失败上抛。
  const attempts = eventsOfType(app, 'assistant/attempt')
  assert.equal(attempts.length, 3, '每一步的一次真实调用各一条 attempt')
  // 这一段脚本先吐文本再结束：有非终止事件，所以带 firstTokenMs。
  assert.equal(typeof dataOf(attempts.at(-1)).firstTokenMs, 'number')
  assert.deepEqual(attemptWithoutTiming(dataOf(attempts.at(-1))), {
    step: 1,
    attempt: 1,
    provider: ROUTE.provider,
    model: ROUTE.model,
    outcome: 'completed',
    usage: { inputTokens: 3, outputTokens: 1 },
  })
  assert.equal(eventsOfType(app, 'assistant/message').length, 2)
  assert.equal(eventsOfType(app, 'tool/result').length, 1)
  assert.equal(dataOf(eventsOfType(app, 'turn/end').at(-1)).outcome, 'failed')

  // 已经超限的会话再发输入：步骤入口就失败，不产生任何新请求。
  handle.send({ content: '第三轮' })
  await assert.rejects(() => handle.whenIdle(), /budget exceeded: total 14\/12/)
  assert.equal(requests.length, 3)
  assert.equal(app.errors.filter((message) => message.includes('budget exceeded')).length, 2)
  await handle.dispose()
  await app.ctx.fiber.dispose()
})

test('2) 边界：累计恰好等于上限仍放行，超过才失败', async () => {
  const app = await boot()
  const budget = budgetState({ maxTotalTokens: 10 })
  const requests = installLlm(app.ctx, [
    [
      { type: 'tool-call', callId: 'c1', name: 'noop', arguments: '{}' },
      { type: 'done', finishReason: 'tool-calls', usage: { inputTokens: 4, outputTokens: 3 } },
    ],
    [{ type: 'done', finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 1 } }],
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId, budget) })
  handle.send({ content: '刚好到上限' })
  await handle.whenIdle()
  assert.equal(requests.length, 2)
  assert.deepEqual(budget.used, { inputTokens: 6, outputTokens: 4 })
  assert.equal(app.errors.length, 0)
  assert.equal(dataOf(eventsOfType(app, 'turn/end').at(-1)).outcome, 'completed')
  await handle.dispose()
  await app.ctx.fiber.dispose()
})

test('3) 分项上限：input 超限时点名 input 与总数', async () => {
  const app = await boot()
  const budget = budgetState({ maxInputTokens: 5, maxOutputTokens: 100, maxTotalTokens: 1000 })
  installLlm(app.ctx, [
    [{ type: 'done', finishReason: 'stop', usage: { inputTokens: 6, outputTokens: 1 } }],
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId, budget) })
  handle.send({ content: '超输入' })
  await assert.rejects(() => handle.whenIdle(), /budget exceeded: input 6\/5/)
  assert.deepEqual(budget.used, { inputTokens: 6, outputTokens: 1 })
  assert.equal(eventsOfType(app, 'assistant/message').length, 0)
  // 调用本身成功，attempt 记 completed 与真实用量；超限是这一轮的组织失败，
  // 不伪造成 provider 失败。脚本只有终止事件，所以只记 durationMs。
  assert.equal(dataOf(eventsOfType(app, 'assistant/attempt')[0]).firstTokenMs, undefined)
  assert.deepEqual(attemptWithoutTiming(dataOf(eventsOfType(app, 'assistant/attempt')[0])), {
    step: 1,
    attempt: 1,
    provider: ROUTE.provider,
    model: ROUTE.model,
    outcome: 'completed',
    usage: { inputTokens: 6, outputTokens: 1 },
  })
  assert.equal(dataOf(eventsOfType(app, 'turn/end').at(-1)).outcome, 'failed')
  await handle.dispose()
  await app.ctx.fiber.dispose()
})

test('4) 恢复等价：已有用量超限时，第一次请求前就失败', async () => {
  const app = await boot()
  const budget = budgetState({ maxTotalTokens: 10 }, { inputTokens: 9, outputTokens: 2 })
  const requests = installLlm(app.ctx, [])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId, budget) })
  handle.send({ content: '恢复后继续' })
  await assert.rejects(() => handle.whenIdle(), /budget exceeded: total 11\/10/)
  assert.equal(requests.length, 0)
  const turnEnd = eventsOfType(app, 'turn/end').at(-1)
  assert.equal(dataOf(turnEnd).outcome, 'failed')
  const stepEnd = eventsOfType(app, 'step/end').at(-1)
  assert.equal(dataOf(stepEnd).outcome, 'failed')
  assert.equal(dataOf(stepEnd).error, 'budget exceeded: total 11/10')
  await handle.dispose()
  await app.ctx.fiber.dispose()
})

test('5) usage 缺失：不猜、不累加，轮次照常完成', async () => {
  const app = await boot()
  const budget = budgetState({ maxTotalTokens: 1 })
  installLlm(app.ctx, [[{ type: 'done', finishReason: 'stop' }]])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId, budget) })
  handle.send({ content: '没有 usage' })
  await handle.whenIdle()
  assert.deepEqual(budget.used, { inputTokens: 0, outputTokens: 0 })
  assert.equal(app.errors.length, 0)
  assert.equal(dataOf(eventsOfType(app, 'turn/end').at(-1)).outcome, 'completed')
  await handle.dispose()
  await app.ctx.fiber.dispose()
})

test('6) 失败尝试的 usage 也累计，下一轮在入口被预算拒绝', async () => {
  const app = await boot()
  const budget = budgetState({ maxTotalTokens: 8 })
  const requests = installLlm(app.ctx, [
    [{ type: 'error', code: 'PROVIDER_ERROR', message: 'boom', usage: { inputTokens: 5, outputTokens: 5 } }],
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId, budget) })
  handle.send({ content: '会失败' })
  await assert.rejects(() => handle.whenIdle(), /boom/)
  assert.deepEqual(budget.used, { inputTokens: 5, outputTokens: 5 })
  assert.equal(requests.length, 1)

  handle.send({ content: '再来一轮' })
  await assert.rejects(() => handle.whenIdle(), /budget exceeded: total 10\/8/)
  assert.equal(requests.length, 1)
  await handle.dispose()
  await app.ctx.fiber.dispose()
})

test('7) 未设置预算：行为与旧版一致，usage 不影响轮次', async () => {
  const app = await boot()
  const requests = installLlm(app.ctx, [
    [{ type: 'done', finishReason: 'stop', usage: { inputTokens: 99, outputTokens: 99 } }],
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })
  handle.send({ content: '没有预算' })
  await handle.whenIdle()
  assert.equal(requests.length, 1)
  assert.equal(app.errors.length, 0)
  assert.equal(dataOf(eventsOfType(app, 'turn/end').at(-1)).outcome, 'completed')
  await handle.dispose()
  await app.ctx.fiber.dispose()
})
