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
import ToolRegistry from '@new-harness/tools'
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
 * 按规定的挂载顺序启动一个应用：agent → record → llm → context → tools → loop。
 * @returns context、一条待绑定的 record、错误观察面与 loop fiber。
 */
async function boot(): Promise<Booted> {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(RecordStore)
  await ctx.use(LlmRegistry)
  await ctx.use(ContextRegistry)
  await ctx.use(ToolRegistry)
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
  return record.events()
    .filter((event) => event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result')
    .map((event) => {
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
  // 驱动还在收尾：阶段停在 stopping，等 abort 以 agent/error 结算后才回 idle。
  assert.equal(handle.agent.phase, 'stopping')
  await waitFor('abort surfaced as agent/error', () => app.errors.length === 1)
  await waitFor('agent settled idle', () => handle.agent.phase === 'idle')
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

test('8) 未知工具写成错误结果，回合继续', async () => {
  const app = await boot()
  installLlm(app.ctx, [[
    { type: 'tool-call', callId: 'call-1', name: 'search', arguments: '{"q":"x"}' },
    { type: 'done', finishReason: 'tool-calls' },
  ], say('没查到')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '帮我查' })
  await handle.whenIdle()

  assert.deepEqual(turnLog(app), [
    'user/message:帮我查',
    'assistant/message:',
    'tool/result:unknown tool "search"',
    'assistant/message:没查到',
  ])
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

test('14) ReAct：工具调用→执行→写回→再调模型→收尾', async () => {
  const app = await boot()
  app.ctx.tools.declare({
    name: 'read',
    description: 'read a path',
    parameters: { type: 'object' },
    execute(input) {
      return { content: `read:${(input as { path: string }).path}` }
    },
  })
  const llm = installLlm(app.ctx, [
    [
      { type: 'tool-call', callId: 'c1', name: 'read', arguments: '{"path":"a.txt"}' },
      { type: 'done', finishReason: 'tool-calls' },
    ],
    say('读完了'),
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '读 a.txt' })
  await handle.whenIdle()

  assert.deepEqual(turnLog(app), [
    'user/message:读 a.txt',
    'assistant/message:',
    'tool/result:read:a.txt',
    'assistant/message:读完了',
  ])
  const second = llm.requests[1]?.messages ?? []
  assert.deepEqual(second[0], { role: 'user', content: '读 a.txt' })
  assert.deepEqual(second[1], {
    role: 'assistant',
    content: '',
    toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"a.txt"}' }],
  })
  assert.deepEqual(second[2], { role: 'tool', content: 'read:a.txt', toolCallId: 'c1' })
  await handle.dispose()
})

test('15) 工具失败写成 isError 文本，回合继续', async () => {
  const app = await boot()
  app.ctx.tools.declare({
    name: 'boom',
    description: 'boom',
    parameters: { type: 'object' },
    execute() {
      throw new Error('kaboom')
    },
  })
  installLlm(app.ctx, [
    [
      { type: 'tool-call', callId: 'c1', name: 'boom', arguments: '{}' },
      { type: 'done', finishReason: 'tool-calls' },
    ],
    say('工具失败了'),
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '试一下' })
  await handle.whenIdle()

  assert.deepEqual(turnLog(app), [
    'user/message:试一下',
    'assistant/message:',
    'tool/result:tool "boom" failed: kaboom',
    'assistant/message:工具失败了',
  ])
  const toolResult = app.ctx.records
    .get(app.recordId)
    ?.events()
    .find((event) => event.type === 'tool/result')
  assert.equal((toolResult?.data as { isError?: boolean }).isError, true)
  assert.deepEqual(app.errors, [])
  await handle.dispose()
})

test('16) maxSteps 超限时以 agent/error 收场，不无限循环', async () => {
  const app = await boot()
  app.ctx.tools.declare({
    name: 'loop',
    description: 'loop',
    parameters: { type: 'object' },
    execute() {
      return { content: 'again' }
    },
  })
  const round = (id: string): Step[] => [
    { type: 'tool-call', callId: id, name: 'loop', arguments: '{}' },
    { type: 'done', finishReason: 'tool-calls' },
  ]
  installLlm(app.ctx, [round('c1'), round('c2'), round('c3')])
  const handle = await app.ctx.agents.create({
    driver: { ...binding(app.recordId), maxSteps: 2 },
  })

  handle.send({ content: '死循环' })
  await assert.rejects(handle.whenIdle(), /exceeded maxSteps/)

  assert.ok(app.errors.some((error) => /exceeded maxSteps/.test(error)))
  assert.deepEqual(
    turnLog(app).filter((entry) => entry.startsWith('tool/result:')),
    ['tool/result:again', 'tool/result:again'],
  )
  await handle.dispose()
})

test('17) ctx.tools 的 schema 进入请求', async () => {
  const app = await boot()
  app.ctx.tools.declare({
    name: 'read',
    description: 'read a path',
    parameters: { type: 'object' },
    execute() {
      return { content: 'ok' }
    },
  })
  const llm = installLlm(app.ctx, [say('好')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: 'hi' })
  await handle.whenIdle()

  assert.deepEqual(llm.requests[0].tools?.map((entry) => entry.name), ['read'])
  await handle.dispose()
})
test('18) 工具执行中途取消：为悬挂调用补 isError 结果，下一轮历史仍合法', async () => {
  const app = await boot()
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => { markStarted = resolve })
  app.ctx.tools.declare({
    name: 'hang',
    description: 'hang',
    parameters: { type: 'object' },
    execute(_input, context) {
      markStarted()
      return new Promise((_resolve, reject) => {
        context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  })
  const llm = installLlm(app.ctx, [
    [
      { type: 'tool-call', callId: 'c1', name: 'hang', arguments: '{}' },
      { type: 'done', finishReason: 'tool-calls' },
    ],
    say('继续'),
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '开始' })
  await started
  handle.cancel({ kind: 'user' })

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  await waitFor(
    'error tool result after abort',
    () => record.events().some((event) => event.type === 'tool/result'),
  )
  const toolResults = record.events().filter((event) => event.type === 'tool/result')
  assert.equal(toolResults.length, 1)
  assert.equal((toolResults[0]?.data as { isError?: boolean }).isError, true)

  // 下一轮从 record 重建历史：assistant(toolCalls) 后面有对应的 tool 结果。
  handle.send({ content: '继续' })
  await handle.whenIdle()
  const second = llm.requests[1]?.messages ?? []
  const toolIndex = second.findIndex((message) => message.role === 'tool')
  assert.ok(toolIndex >= 0, 'history must contain the answered tool call')
  assert.equal(second[toolIndex]?.toolCallId, 'c1')
  await handle.dispose()
})
test('19) turn/step 生命周期写入 record，步骤与结果可从日志重放', async () => {
  const app = await boot()
  installLlm(app.ctx, [say('完成')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '做一件事' })
  await handle.whenIdle()

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const events = record.events()
  assert.deepEqual(events.map((event) => event.type), [
    'turn/start',
    'user/message',
    'step/start',
    'request/header',
    'assistant/message',
    'step/end',
    'turn/end',
  ])
  assert.deepEqual(events.at(-1)?.data, { steps: 1, outcome: 'completed' })
  assert.deepEqual(events[2]?.data, { index: 1 })
  assert.deepEqual(events[5]?.data, { index: 1, toolCalls: 0 })
  await handle.dispose()
})

test('20) 模型失败时 attempt 只记一次并带稳定码，turn/end 记录 failed，且不留下 step/end', async () => {
  const app = await boot()
  installLlm(app.ctx, [[new Error('boom')]])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '失败的一轮' })
  await assert.rejects(handle.whenIdle(), /boom/)

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const events = record.events()
  assert.deepEqual(events.map((event) => event.type), [
    'turn/start',
    'user/message',
    'step/start',
    'request/header',
    'assistant/attempt',
    'turn/end',
  ])
  assert.deepEqual(events.at(-1)?.data, { steps: 1, outcome: 'failed' })
  assert.deepEqual(events[4]?.data, {
    step: 1,
    outcome: 'failed',
    error: 'PROVIDER_ERROR: provider "stub" failed: boom',
  })
  await handle.dispose()
})

test('21) 取消终止：assistant/attempt 只记一次且带 ABORTED 码，turn/end 记 cancelled', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [[{ hold: true }]])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '停一下' })
  await waitFor('llm call in flight', () => llm.signals.length === 1)
  handle.cancel({ kind: 'user' })
  await waitFor('agent settled idle', () => handle.agent.phase === 'idle')

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const attempts = record.events().filter((event) => event.type === 'assistant/attempt')
  assert.equal(attempts.length, 1, '一次取消只记一条 attempt')
  const data = attempts[0]?.data as { step: number; outcome: string; error: string }
  assert.equal(data.step, 1)
  assert.equal(data.outcome, 'cancelled')
  assert.match(data.error, /^ABORTED: /)
  assert.deepEqual(record.events().at(-1)?.data, { steps: 1, outcome: 'cancelled' })
  await handle.dispose()
})

test('22) request/header 记录当步工具名，没有工具时省略该字段', async () => {
  const app = await boot()
  installLlm(app.ctx, [say('一'), say('二')])
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const headers = (): Array<Record<string, unknown>> => record.events()
    .filter((event) => event.type === 'request/header')
    .map((event) => event.data as Record<string, unknown>)
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '没有工具' })
  await handle.whenIdle()
  assert.deepEqual(headers(), [{ step: 1, provider: ROUTE.provider, model: ROUTE.model }])

  app.ctx.tools.declare({
    name: 'read',
    description: 'read a path',
    parameters: { type: 'object' },
    execute() {
      return { content: 'ok' }
    },
  })
  app.ctx.tools.declare({
    name: 'write',
    description: 'write a path',
    parameters: { type: 'object' },
    execute() {
      return { content: 'ok' }
    },
  })
  handle.send({ content: '带工具' })
  await handle.whenIdle()
  assert.deepEqual(headers().at(-1), {
    step: 1,
    provider: ROUTE.provider,
    model: ROUTE.model,
    tools: ['read', 'write'],
  })
  await handle.dispose()
})

test('23) binding.controls 与 provider 默认值合并进请求，request/header 记录生效值', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [say('好')])
  // register 路径没有模型目录；configure 仍能给 provider 配默认值，由 prepareCall 合并。
  app.ctx.llm.configure(ROUTE.provider, { temperature: 0.2 })
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const handle = await app.ctx.agents.create({
    driver: {
      ...binding(app.recordId),
      controls: { reasoningEffort: 'high', maxTokens: 128, stop: ['END'] },
    },
  })

  handle.send({ content: '生成参数' })
  await handle.whenIdle()

  // 显式 controls 优先；temperature 来自 provider 默认值。
  assert.equal(llm.requests[0]?.reasoningEffort, 'high')
  assert.equal(llm.requests[0]?.maxTokens, 128)
  assert.equal(llm.requests[0]?.temperature, 0.2)
  assert.deepEqual(llm.requests[0]?.stop, ['END'])
  const header = record.events().find((event) => event.type === 'request/header')
  assert.deepEqual(header?.data, {
    step: 1,
    provider: ROUTE.provider,
    model: ROUTE.model,
    reasoningEffort: 'high',
    maxTokens: 128,
    temperature: 0.2,
    stop: ['END'],
  })
  await handle.dispose()
})

test('24) 非法 binding.controls 在发请求前失败，错误指向绑定字段', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [say('不该被调用')])
  const handle = await app.ctx.agents.create({
    driver: { ...binding(app.recordId), controls: { temperature: 3 } },
  })

  handle.send({ content: 'x' })
  await assert.rejects(handle.whenIdle(), /binding\.controls\.temperature must be a number within \[0,2\]/)
  assert.equal(llm.requests.length, 0)
  // 绑定校验在开轮之前失败，不留下半轮记录（与 route 非法时一致）。
  assert.deepEqual(turnLog(app), [])
  await handle.dispose()

  // stop 与控制参数同口径：空数组在发请求前被拦下。
  const badStop = await app.ctx.agents.create({
    driver: { ...binding(app.recordId), controls: { stop: [] } },
  })
  badStop.send({ content: 'x' })
  await assert.rejects(
    badStop.whenIdle(),
    /binding\.controls\.stop must be a non-empty array of non-empty strings/,
  )
  assert.equal(llm.requests.length, 0)
  assert.deepEqual(turnLog(app), [])
  await badStop.dispose()
})

test('25) 请求形状契约：system 拼接、工具名与 request/header 逐字段一致', async () => {
  const app = await boot()
  app.ctx.context.registerSection({ name: 'persona', text: '你是助手' })
  app.ctx.context.registerToolSchemas({
    name: 'extra',
    schemas: () => [{ name: 'ctx-tool', description: 'context 提供的工具', parameters: { type: 'object' } }],
  })
  app.ctx.tools.declare({
    name: 'read',
    description: 'read a path',
    parameters: { type: 'object' },
    execute() {
      return { content: 'ok' }
    },
  })
  const llm = installLlm(app.ctx, [say('好')])
  const handle = await app.ctx.agents.create({
    driver: {
      ...binding(app.recordId),
      systemPrompt: '子 agent 追加段',
      controls: { maxTokens: 64 },
    },
  })

  handle.inject({ content: '工作区备注' })
  handle.send({ content: '开始' })
  await handle.whenIdle()

  // system = context sections 与 binding.systemPrompt 用空行连接，作为首条消息。
  const request = llm.requests[0]
  assert.deepEqual(request?.messages, [
    { role: 'system', content: '你是助手\n\n子 agent 追加段' },
    { role: 'user', content: '工作区备注' },
    { role: 'user', content: '开始' },
  ])
  assert.deepEqual(request?.tools?.map((tool) => tool.name), ['read', 'ctx-tool'])
  assert.equal(request?.maxTokens, 64)

  // header 与真正发出去的请求同一份事实：路由、生效参数、工具名。
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const header = record.events().find((event) => event.type === 'request/header')
  assert.deepEqual(header?.data, {
    step: 1,
    provider: ROUTE.provider,
    model: ROUTE.model,
    maxTokens: 64,
    tools: ['read', 'ctx-tool'],
  })
  await handle.dispose()
})
