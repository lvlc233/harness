/**
 * loop 包的契约测试：一轮 user→assistant、两次输入的先后、绑定校验失败、
 * 模型失败、cancel 中止、dispose，以及工具调用的投影与不执行。
 *
 * 模型一律是注册进 `ctx.llm` 的脚本化 provider，不涉及任何真实网络；
 * record 用内存里的 `ctx.records`，不加持久化。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { Context } from 'cordis'
import type { Fiber } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RecordStore from '@new-harness/record'
import type { CallId, RecordId } from '@new-harness/record'
import LlmRegistry from '@new-harness/llm'
import type { ChatRequest, StreamEvent } from '@new-harness/llm'
import ContextRegistry from '@new-harness/context'
import AgentLoop from '../src/index.ts'
import type { LoopBinding } from '../src/index.ts'

/** 脚本里「挂起到被 abort 为止」的一步。 */
interface Hold {
  readonly hold: true
}

/** provider 脚本的一步：吐事件、抛错，或挂着等取消。 */
type Step = StreamEvent | Error | Hold

/** 测试里唯一的 provider 身份；模型名由 provider 自己忽略。 */
const ROUTE = { provider: 'stub', model: 'stub-1' } as const

/** 组装「一段文本 + 正常结束」的脚本。 */
function say(text: string): Step[] {
  return [
    { type: 'text-delta', text },
    { type: 'done', finishReason: 'stop' },
  ]
}

/** 绑定形状的唯一构造点，避免每个用例重复写字面量。 */
function binding(record: RecordId): LoopBinding {
  return { record, route: { provider: ROUTE.provider, model: ROUTE.model } }
}

/** 脚本化 provider 的观察面。 */
interface ScriptedLlm {
  /** 每次调用收到的请求，按调用顺序。 */
  readonly requests: ChatRequest[]
  /** 每次调用收到的取消信号，与 `requests` 一一对应。 */
  readonly signals: Array<AbortSignal | undefined>
}

/**
 * 把一个脚本化 provider 真注册到 `ctx.llm`；每次 `call()` 取走下一段脚本。
 * @param ctx - 已挂载 llm service 的 context。
 * @param scripts - 每轮调用要吐出的事件；用尽后返回空流（以失败告终）。
 * @returns 请求与信号的观察面。
 */
function installLlm(ctx: Context, scripts: Step[][]): ScriptedLlm {
  const requests: ChatRequest[] = []
  const signals: Array<AbortSignal | undefined> = []
  const queue = [...scripts]
  ctx.llm.register(ROUTE.provider, () => ({
    async *stream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
      requests.push(request)
      signals.push(signal)
      for (const step of queue.shift() ?? []) {
        if (step instanceof Error) throw step
        if ('hold' in step) {
          // 真实 provider 会监听 signal；这里用同一个约定模拟「调用进行中被取消」。
          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => reject(new Error('aborted'))
            if (signal?.aborted === true) {
              onAbort()
              return
            }
            signal?.addEventListener('abort', onAbort, { once: true })
          })
          continue
        }
        yield step
      }
    },
  }))
  return { requests, signals }
}

/** 一个装好 agent/record/llm/loop 的应用。 */
interface Booted {
  readonly ctx: Context
  readonly recordId: RecordId
  /** `agent/error` 收到的错误消息，按发生顺序。 */
  readonly errors: string[]
  /** loop service 所在的 fiber，用于验证 driver 注册的生命周期。 */
  readonly loopFiber: Fiber
}

/**
 * 按规定的挂载顺序启动一个应用：agent → record → llm → context → loop。
 * @returns context、一条待绑定的 record、错误观察面与 loop fiber。
 */
async function boot(): Promise<Booted> {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(RecordStore)
  await ctx.use(LlmRegistry)
  await ctx.use(ContextRegistry)
  const loopFiber = await ctx.use(AgentLoop)
  const record = ctx.records.create()
  const errors: string[] = []
  ctx.on('agent/error', (_agent, error) => {
    errors.push(error instanceof Error ? error.message : String(error))
  })
  return { ctx, recordId: record.id, errors, loopFiber }
}

/** 把 record 的 event 日志压成 `类型:正文` 的易读快照。 */
function turnLog(app: Booted): string[] {
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record, 'bound record should still be registered')
  return record.events().map((event) => {
    const data = event.data as { content: string }
    return `${event.type}:${data.content}`
  })
}

/** 轮询等待某个条件成立，超时即失败，避免用固定 sleep 猜测时序。 */
async function waitFor(label: string, predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

test('1) 一轮：用户消息进 record，派生历史调模型，回复写回，agent 回 idle', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [say('你好，我在。')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '你好' })
  await handle.whenIdle()

  assert.deepEqual(turnLog(app), [
    'user/message:你好',
    'assistant/message:你好，我在。',
  ])
  assert.equal(llm.requests.length, 1)
  assert.deepEqual(llm.requests[0].messages, [{ role: 'user', content: '你好' }])
  assert.deepEqual(llm.requests[0].route, { provider: 'stub', model: 'stub-1' })
  assert.equal(handle.agent.phase, 'idle')
  assert.deepEqual(app.errors, [])
  await handle.dispose()
})

test('2) 两次输入按入队顺序各走一轮，第二次请求带着前一轮的历史', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [say('回复甲'), say('回复乙')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '甲' })
  handle.send({ content: '乙' })
  await handle.whenIdle()

  assert.deepEqual(turnLog(app), [
    'user/message:甲',
    'assistant/message:回复甲',
    'user/message:乙',
    'assistant/message:回复乙',
  ])
  assert.equal(llm.requests.length, 2)
  assert.deepEqual(llm.requests[1].messages, [
    { role: 'user', content: '甲' },
    { role: 'assistant', content: '回复甲' },
    { role: 'user', content: '乙' },
  ])
  await handle.dispose()
})

test('3) record 未注册：agent/error、回 idle，循环不退出', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [])
  const handle = await app.ctx.agents.create({
    driver: { record: brandString<RecordId>('missing'), route: { provider: 'stub', model: 'stub-1' } },
  })

  handle.send({ content: '一' })
  await assert.rejects(handle.whenIdle(), /record "missing" is not registered/)
  assert.equal(handle.agent.phase, 'idle')

  handle.send({ content: '二' })
  await assert.rejects(handle.whenIdle(), /record "missing" is not registered/)
  assert.equal(app.errors.length, 2)
  assert.equal(llm.requests.length, 0)
  await handle.dispose()
})

test('4) 绑定不合法（route 缺字段 / 负载不是对象）：同样走失败通道', async () => {
  const app = await boot()
  installLlm(app.ctx, [])

  const badRoute = await app.ctx.agents.create({
    driver: { record: app.recordId, route: { provider: 'stub' } },
  })
  badRoute.send({ content: 'x' })
  await assert.rejects(badRoute.whenIdle(), /binding\.route must contain non-empty provider and model/)
  assert.equal(badRoute.agent.phase, 'idle')

  const badPayload = await app.ctx.agents.create({})
  badPayload.send({ content: 'y' })
  await assert.rejects(badPayload.whenIdle(), /payload must be an object with \{ record, route \}/)
  assert.equal(badPayload.agent.phase, 'idle')

  assert.equal(app.errors.length, 2)
  assert.deepEqual(turnLog(app), [])
  await badRoute.dispose()
  await badPayload.dispose()
})

test('5) 模型抛错：agent/error、只留下用户消息，之后还能继续', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [[new Error('boom')], say('恢复了')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '第一句' })
  await assert.rejects(handle.whenIdle(), /provider "stub" failed: boom/)
  assert.deepEqual(turnLog(app), ['user/message:第一句'])
  assert.equal(handle.agent.phase, 'idle')

  handle.send({ content: '第二句' })
  await handle.whenIdle()
  assert.deepEqual(turnLog(app), [
    'user/message:第一句',
    'user/message:第二句',
    'assistant/message:恢复了',
  ])
  assert.equal(llm.requests.length, 2)
  await handle.dispose()
})

test('6) cancel 中止进行中的请求：signal 被 abort、不写 assistant、可继续下一轮', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [[{ hold: true }], say('继续了')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '停一下' })
  await waitFor('llm call in flight', () => llm.signals.length === 1)
  assert.equal(handle.agent.phase, 'running')

  handle.cancel({ kind: 'user' })
  assert.equal(handle.agent.phase, 'idle')
  await waitFor('abort surfaced as agent/error', () => app.errors.length === 1)
  assert.equal(llm.signals[0]?.aborted, true)
  assert.deepEqual(turnLog(app), ['user/message:停一下'])

  handle.send({ content: '继续' })
  await handle.whenIdle()
  assert.deepEqual(turnLog(app), [
    'user/message:停一下',
    'user/message:继续',
    'assistant/message:继续了',
  ])
  await handle.dispose()
})

test('7) dispose：中止进行中的请求、循环退出、agent 离开注册表', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [[{ hold: true }]])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '慢请求' })
  await waitFor('llm call in flight', () => llm.signals.length === 1)
  await handle.dispose()

  assert.equal(llm.signals[0]?.aborted, true)
  assert.deepEqual(turnLog(app), ['user/message:慢请求'])
  assert.deepEqual(app.ctx.agents.list(), [])
})

test('8) 工具调用不在本层执行：文本为空时也写一条空 assistant', async () => {
  const app = await boot()
  installLlm(app.ctx, [[
    { type: 'tool-call', callId: 'call-1', name: 'search', arguments: '{"q":"x"}' },
    { type: 'done', finishReason: 'tool-calls' },
  ]])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '帮我查' })
  await handle.whenIdle()

  assert.deepEqual(turnLog(app), ['user/message:帮我查', 'assistant/message:'])
  assert.deepEqual(app.errors, [])
  await handle.dispose()
})

test('9) 派生历史里的 tool 结果带着 toolCallId 传给模型', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [say('收到')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  record.append('tool/result', { callId: brandString<CallId>('call-1'), content: '结果文本' })

  handle.send({ content: '继续' })
  await handle.whenIdle()

  assert.deepEqual(llm.requests[0].messages, [
    { role: 'tool', content: '结果文本', toolCallId: 'call-1' },
    { role: 'user', content: '继续' },
  ])
  await handle.dispose()
})

test('10) 卸载 loop 的 fiber 后 driver 注册随之移除', async () => {
  const app = await boot()
  installLlm(app.ctx, [say('不该被调用')])

  await app.loopFiber.dispose()

  await assert.rejects(
    app.ctx.agents.create({ driver: binding(app.recordId) }),
    /no agent driver registered/,
  )
})

test('11) context 的 sections 成为请求首条 system 消息', async () => {
  const app = await boot()
  app.ctx.context.registerSection({ name: 'persona', text: '你是助手' })
  const llm = installLlm(app.ctx, [say('好')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '嗨' })
  await handle.whenIdle()

  assert.deepEqual(llm.requests[0].messages, [
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '嗨' },
  ])
  await handle.dispose()
})

test('12) 注入内容作为尾部用户消息进入请求', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [say('好')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.inject({ content: '工作区备注' })
  handle.send({ content: '开始' })
  await handle.whenIdle()

  assert.deepEqual(llm.requests[0].messages, [
    { role: 'user', content: '工作区备注' },
    { role: 'user', content: '开始' },
  ])
  await handle.dispose()
})

test('13) context 的工具 schema 进入请求', async () => {
  const app = await boot()
  app.ctx.context.registerToolSchemas({
    name: 'tools',
    schemas: () => [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
  })
  const llm = installLlm(app.ctx, [say('好')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '读文件' })
  await handle.whenIdle()

  assert.deepEqual(llm.requests[0].tools?.map((entry) => entry.name), ['read'])
  await handle.dispose()
})
