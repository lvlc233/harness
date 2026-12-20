/**
 * loop 包的契约测试：一轮 user→assistant、两次输入的先后、绑定校验失败、
 * 模型失败、cancel 中止、dispose、工具调用的投影与不执行，以及 request/snapshot
 * 的去重与「按日志重建每一步请求」。
 *
 * 模型一律是注册进 `ctx.llm` 的脚本化 provider，不涉及任何真实网络；
 * record 用内存里的 `ctx.records`，不加持久化。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { AttachmentService, fileExtension } from '@new-harness/attachment'
import type { FileAttachmentRef, ImageAttachmentRef, StoredImage } from '@new-harness/attachment'
import { Context } from 'cordis'
import type { Fiber } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import type { AgentId } from '@new-harness/agent'
import RecordStore from '@new-harness/record'
import type { CallId, RecordEvent, RecordId } from '@new-harness/record'
import LlmRegistry from '@new-harness/llm'
import type { ChatRequest, StreamEvent } from '@new-harness/llm'
import ContextRegistry from '@new-harness/context'
import ToolRegistry from '@new-harness/tools'
import { createScope } from '@new-harness/scope'
import { REACT_MODE } from '@new-harness/mode'
import AgentLoop, { CONTEXT_WINDOW_FAILURE_CODE, CONTEXT_WINDOW_FAILURE_TEXT } from '../src/index.ts'
import type { LoopBinding } from '../src/index.ts'
import {
  buildRequest,
  replayRequests,
  requestHeader,
  requestSnapshotEvent,
  requestSnapshotHash,
} from '../src/request.ts'
import type { RequestSnapshot, RequestSnapshotEvent } from '../src/request.ts'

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
  return {
    record,
    route: { provider: ROUTE.provider, model: ROUTE.model },
    mode: REACT_MODE,
  }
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
  const record = ctx.records.create({ kind: 'memory' })
  const errors: string[] = []
  ctx.on('agent/error', (_agent, error) => {
    errors.push(error instanceof Error ? error.message : String(error))
  })
  return { ctx, recordId: record.id, errors, loopFiber }
}

/**
 * 去掉 `request/header` 上的输入估算字段。
 *
 * 估算每步都会写（见「输入估算」用例）；只关心路由、工具名与生成参数的断言用
 * 它保持原有字段比较不变。
 * @param data - `request/header` 的事件数据。
 * @returns 不含 `estimatedInputTokens` / `estimate` / `contextWindow` 的副本。
 */
function headerWithoutEstimate(data: unknown): Record<string, unknown> {
  const rest = { ...(data as Record<string, unknown>) }
  delete rest.estimatedInputTokens
  delete rest.estimate
  delete rest.contextWindow
  return rest
}

/**
 * 摘掉 `assistant/attempt` 上的计时字段，并断言计时契约本身成立。
 *
 * 计时来自注册表的真实时钟，值不可预知；路由、结局与用量仍按原有形状逐字比较，
 * 计时只在这里守住「`durationMs` 必在且是 ≥0 的整数；`firstTokenMs` 在给出时同样
 * 是 ≥0 的整数」这几条。
 * @param data - `assistant/attempt` 的事件数据。
 * @returns 不含 `firstTokenMs` / `durationMs` 的副本。
 */
function attemptWithoutTiming(data: unknown): Record<string, unknown> {
  const rest = { ...(data as Record<string, unknown>) }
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

/**
 * 读出 record 里的全部 `request/snapshot` 负载。
 * @param app - 已启动的应用。
 * @returns 快照事件负载，按日志顺序。
 */
function snapshotEvents(app: Booted): RequestSnapshotEvent[] {
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record, 'bound record should still be registered')
  return record.events()
    .filter((event) => event.type === 'request/snapshot')
    .map((event) => event.data as RequestSnapshotEvent)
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
    driver: {
      record: brandString<RecordId>('missing'),
      route: { provider: 'stub', model: 'stub-1' },
      mode: REACT_MODE,
    },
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
  await record.append('tool/result', { callId: brandString<CallId>('call-1'), content: '结果文本' })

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

test('16) 长工具循环跑到模型结束，没有 step 上限', async () => {
  const app = await boot()
  app.ctx.tools.declare({
    name: 'loop',
    description: 'loop',
    parameters: { type: 'object' },
    execute() {
      return { content: 'again' }
    },
  })
  const scripts: Step[][] = []
  for (let index = 0; index < 10; index += 1) {
    scripts.push([
      { type: 'tool-call', callId: `c${index}`, name: 'loop', arguments: '{}' },
      { type: 'done', finishReason: 'tool-calls' },
    ])
  }
  scripts.push(say('done'))
  installLlm(app.ctx, scripts)
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '长循环' })
  await handle.whenIdle()

  assert.deepEqual(app.errors, [])
  assert.equal(turnLog(app).filter((entry) => entry.startsWith('tool/result:')).length, 10)
  assert.ok(turnLog(app).includes('assistant/message:done'))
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
    'request/snapshot',
    'assistant/attempt',
    'assistant/message',
    'step/end',
    'turn/end',
  ])
  assert.deepEqual(events.at(-1)?.data, { steps: 1, outcome: 'completed' })
  assert.deepEqual(events[2]?.data, { index: 1 })
  // 一次真实调用一条 attempt：成功的调用也记，带真实 provider/model 与序号，
  // 以及从首个非终止事件起算的计时。
  const attemptData = events[5]?.data as Record<string, unknown>
  assert.equal(typeof attemptData.firstTokenMs, 'number', '有文本事件时记 firstTokenMs')
  assert.deepEqual(attemptWithoutTiming(attemptData), {
    step: 1,
    attempt: 1,
    provider: ROUTE.provider,
    model: ROUTE.model,
    outcome: 'completed',
  })
  assert.deepEqual(events[6]?.data, { content: '完成' })
  assert.deepEqual(events[7]?.data, { index: 1, toolCalls: 0 })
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
    'request/snapshot',
    'assistant/attempt',
    'turn/end',
  ])
  assert.deepEqual(events.at(-1)?.data, { steps: 1, outcome: 'failed' })
  // provider 一上来就抛错：没有任何事件，只记 durationMs。
  const attemptData = events[5]?.data as Record<string, unknown>
  assert.equal(attemptData.firstTokenMs, undefined, '没有事件的尝试只有 durationMs')
  assert.deepEqual(attemptWithoutTiming(attemptData), {
    step: 1,
    attempt: 1,
    provider: ROUTE.provider,
    model: ROUTE.model,
    outcome: 'failed',
    error: 'PROVIDER_ERROR: provider "stub" failed: boom',
  })
  await handle.dispose()
})

test('20b) provider 错误文本含 abort 时仍记 failed，不冒充用户取消', async () => {
  const app = await boot()
  installLlm(app.ctx, [[new Error('upstream abort while reading')]])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '失败的一轮' })
  await assert.rejects(handle.whenIdle(), /upstream abort/)

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const events = record.events()
  assert.deepEqual(events.at(-1)?.data, { steps: 1, outcome: 'failed' })
  const attemptData = events.find((event) => event.type === 'assistant/attempt')?.data as Record<string, unknown>
  assert.equal(attemptData.outcome, 'failed')
  assert.match(String(attemptData.error), /^PROVIDER_ERROR: /)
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
  const data = attempts[0]?.data as {
    step: number
    attempt: number
    provider: string
    model: string
    outcome: string
    error: string
    firstTokenMs?: number
    durationMs?: number
  }
  assert.equal(data.step, 1)
  assert.equal(data.attempt, 1)
  assert.equal(data.provider, ROUTE.provider)
  assert.equal(data.model, ROUTE.model)
  assert.equal(data.outcome, 'cancelled')
  assert.match(data.error, /^ABORTED: /)
  // 被挂起后取消：没有任何事件，只记 durationMs。
  assert.equal(data.firstTokenMs, undefined)
  assert.equal(Number.isInteger(data.durationMs), true)
  assert.ok((data.durationMs as number) >= 0)
  assert.deepEqual(record.events().at(-1)?.data, { steps: 1, outcome: 'cancelled' })
  await handle.dispose()
})

test('21b) 工具执行期间取消：结果照写、本步 cancelled、不再进入下一步', async () => {
  const app = await boot()
  let release: (() => void) | undefined
  let started = false
  app.ctx.tools.declare({
    name: 'slow',
    description: 'waits until released',
    parameters: { type: 'object' },
    async execute() {
      started = true
      await new Promise<void>((resolve) => { release = resolve })
      return { content: 'slow done' }
    },
  })
  const llm = installLlm(app.ctx, [
    [
      { type: 'tool-call', callId: 'c1', name: 'slow', arguments: '{}' },
      { type: 'done', finishReason: 'tool-calls' },
    ],
    say('不该走到这里'),
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '跑慢工具' })
  await waitFor('tool in flight', () => started)
  handle.cancel({ kind: 'user' })
  release?.()
  await waitFor('agent settled idle', () => handle.agent.phase === 'idle')

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const events = record.events()
  const stepEnd = events.at(-2)?.data as { index: number; toolCalls: number; outcome?: string }
  assert.equal(events.at(-2)?.type, 'step/end')
  assert.equal(stepEnd.outcome, 'cancelled')
  assert.equal(stepEnd.toolCalls, 1)
  // 工具结果照写：assistant 的 toolCalls 必须有配对结果。
  assert.equal(events.filter((event) => event.type === 'tool/result').length, 1)
  assert.deepEqual(events.at(-1)?.data, { steps: 1, outcome: 'cancelled' })
  // 取消后不再发第二步请求。
  assert.equal(llm.requests.length, 1)
  await handle.dispose()
})

test('22) request/header 记录当步工具名，没有工具时省略该字段', async () => {
  const app = await boot()
  installLlm(app.ctx, [say('一'), say('二')])
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const headers = (): Array<Record<string, unknown>> => record.events()
    .filter((event) => event.type === 'request/header')
    .map((event) => headerWithoutEstimate(event.data))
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
  assert.deepEqual(headerWithoutEstimate(header?.data), {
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

  // header 与 buildRequest 的产物同一份事实：路由、prepareCall 准备值、工具名。
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const header = record.events().find((event) => event.type === 'request/header')
  assert.deepEqual(headerWithoutEstimate(header?.data), {
    step: 1,
    provider: ROUTE.provider,
    model: ROUTE.model,
    maxTokens: 64,
    tools: ['read', 'ctx-tool'],
  })
  await handle.dispose()
})


test('26) request/snapshot 的 hash 与键序无关；非派生输入不变时只写一次快照', async () => {
  // canonical 规则：同一内容、不同键序 → 同一个 hash。
  const left: RequestSnapshot = {
    system: '你是助手',
    injected: [],
    tools: [],
    context: {
      sections: [{ name: 'persona', order: 0, text: '你是助手' }],
      variables: { workspace: '/repo' },
    },
  }
  const right: RequestSnapshot = {
    context: {
      variables: { workspace: '/repo' },
      sections: [{ text: '你是助手', order: 0, name: 'persona' }],
    },
    tools: [],
    injected: [],
    system: '你是助手',
  }
  assert.equal(requestSnapshotHash(left), requestSnapshotHash(right))

  const app = await boot()
  app.ctx.tools.declare({
    name: 'read',
    description: 'read a path',
    parameters: { type: 'object' },
    execute() {
      return { content: 'a.txt' }
    },
  })
  installLlm(app.ctx, [
    [
      { type: 'tool-call', callId: 'c1', name: 'read', arguments: '{}' },
      { type: 'done', finishReason: 'tool-calls' },
    ],
    say('读完了'),
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '读 a.txt' })
  await handle.whenIdle()

  const events = snapshotEvents(app)
  assert.equal(events.length, 2)
  const first = events[0]
  const second = events[1]
  const snapshot = first?.snapshot
  assert.ok(snapshot, '第一步写全量快照')
  assert.ok(second)
  // 历史长了，但快照里的非派生输入没变：第二步只写 hash。
  assert.equal(second.hash, first?.hash)
  assert.equal(Object.hasOwn(second, 'snapshot'), false, '非派生输入未变时省略 snapshot')
  assert.equal(requestSnapshotHash(snapshot), first?.hash)

  // 回放：第二步沿用第一条快照，两步重建出的请求各自从 record 派生历史。
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const replayed = replayRequests(record.events())
  assert.equal(replayed.length, 2)
  assert.deepEqual(replayed[1]?.snapshot, snapshot)
  for (const step of replayed) assert.equal(requestSnapshotHash(step.snapshot), step.hash)
  assert.deepEqual(replayed[0]?.request.messages, [{ role: 'user', content: '读 a.txt' }])
  assert.deepEqual(
    replayed[1]?.request.messages.map((message) => message.role),
    ['user', 'assistant', 'tool'],
  )
  await handle.dispose()
})

test('27) 两步 ReAct 的请求可从 record 重建：逐字段等于模型收到的请求', async () => {
  const app = await boot()
  let reads = 0
  app.ctx.context.registerHook({
    name: 'usage',
    apply: (draft) => ({ ...draft, dynamic: [`usage ${++reads}`] }),
  })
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
  const handle = await app.ctx.agents.create({
    driver: {
      ...binding(app.recordId),
      systemPrompt: '子 agent 追加段',
      controls: { maxTokens: 64 },
    },
  })

  handle.inject({ content: '工作区备注' })
  handle.send({ content: '读 a.txt' })
  await handle.whenIdle()

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const replayed = replayRequests(record.events())
  assert.equal(replayed.length, 2)
  // 重建出的请求与假 provider 收到的请求完全相同：system、注入、历史、工具、生成参数。
  assert.deepEqual(replayed[0]?.request, llm.requests[0])
  assert.deepEqual(replayed[1]?.request, llm.requests[1])
  // 动态信息每步只读一次，回放从快照取。上一条请求的注入不会变成历史。
  assert.equal(reads, 2)
  assert.deepEqual(llm.requests[0]?.messages, [
    { role: 'system', content: '子 agent 追加段' },
    { role: 'user', content: '[Harness context]\nusage 1' },
    { role: 'user', content: '工作区备注' },
    { role: 'user', content: '读 a.txt' },
  ])
  const second = llm.requests[1]?.messages
  assert.deepEqual(second?.map((message) => message.role), ['system', 'user', 'assistant', 'tool', 'user'])
  assert.equal(second?.[0]?.content, '子 agent 追加段')
  assert.equal(second?.[1]?.content, '读 a.txt')
  assert.equal(second?.[3]?.content, 'read:a.txt')
  assert.equal(second?.[4]?.content, '[Harness context]\nusage 2')
  // 快照只存非派生输入：没有 messages 字段，历史由 record 派生。
  assert.deepEqual(
    Object.keys(replayed[0]?.snapshot ?? {}).sort(),
    ['context', 'injected', 'system', 'tools'],
  )
  assert.deepEqual(replayed[0]?.snapshot.injected, ['[Harness context]\nusage 1', '工作区备注'])
  assert.deepEqual(replayed[1]?.snapshot.injected, ['[Harness context]\nusage 2'])
  await handle.dispose()
})

test('28) system 变化时写新快照：重放按 hash 分辨两步，section 与变量都在快照里', async () => {
  const app = await boot()
  app.ctx.context.registerSection({ name: 'persona', text: '你是助手' })
  app.ctx.context.registerVariable('workspace', '/repo')
  app.ctx.tools.declare({
    name: 'grow',
    description: 'add a section',
    parameters: { type: 'object' },
    execute() {
      app.ctx.context.registerSection({ name: 'added', text: '后加的段' })
      return { content: 'ok' }
    },
  })
  const llm = installLlm(app.ctx, [
    [
      { type: 'tool-call', callId: 'c1', name: 'grow', arguments: '{}' },
      { type: 'done', finishReason: 'tool-calls' },
    ],
    say('完成'),
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '开始' })
  await handle.whenIdle()

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const events = snapshotEvents(app)
  assert.equal(events.length, 2)
  assert.ok(events[0]?.snapshot, '第一步写全量快照')
  assert.ok(events[1]?.snapshot, 'system 变了，第二步要写新快照')

  const replayed = replayRequests(record.events())
  const [first, second] = replayed
  assert.ok(first)
  assert.ok(second)
  assert.notEqual(first.hash, second.hash)
  assert.equal(first.snapshot.system, '你是助手')
  assert.equal(second.snapshot.system, '后加的段\n\n你是助手')
  assert.deepEqual(
    second.snapshot.context.sections.map((section) => section.name),
    ['added', 'persona'],
  )
  assert.deepEqual(second.snapshot.context.variables, { workspace: '/repo' })
  // 重建出的第二步请求与模型收到的完全一致。
  assert.deepEqual(second.request, llm.requests[1])
  for (const step of replayed) assert.equal(requestSnapshotHash(step.snapshot), step.hash)
  await handle.dispose()
})

test('29) 图片引用在 buildRequest 里解析成内联字节；无附件服务时报清晰错误', async () => {
  const app = await boot()
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const ref: ImageAttachmentRef = {
    id: 'a'.repeat(64),
    mediaType: 'image/png',
    size: 3,
    sha256: 'a'.repeat(64),
  }
  // 引用形状可以同步写进日志；解析发生在组请求时。
  await record.append('user/message', {
    content: '看图',
    blocks: [{ type: 'image', attachment: ref }],
  })

  const input = {
    ctx: app.ctx,
    agentId: brandString<AgentId>('agent-1'),
    record,
    binding: binding(app.recordId),
    injected: [],
    scope: createScope(app.ctx, 'agent-1'),
    signal: new AbortController().signal,
  }
  await assert.rejects(() => buildRequest(input), /no attachment service is mounted/)

  new StubAttachments(app.ctx)
  const built = await buildRequest(input)
  assert.deepEqual(built.request.messages, [{
    role: 'user',
    content: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }],
  }])
  // 快照只存派生不出来的输入，不含解析后的字节。
  assert.equal(JSON.stringify(built.snapshot).includes('AAAA'), false)
})

/** 桩 provider 报告的附件目录；与 `fileLocation()` 拼出的路径同源。 */
const STUB_FILE_DIRECTORY = '/home/attachments'

/**
 * 桩 provider 的文件位置：目录 + 摘要 + 由 mediaType 推出的扩展名。
 * @param ref - 除 `path` 之外的文件身份。
 * @returns 绝对路径。
 */
function stubFileLocation(ref: Omit<FileAttachmentRef, 'path'>): string {
  return `${STUB_FILE_DIRECTORY}/${ref.sha256}${fileExtension(ref.mediaType)}`
}

/** 只返回固定字节的内存附件 provider，供请求解析测试使用。 */
class StubAttachments extends AttachmentService {
  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx)
  }

  /** 桩不落盘；目录只用来让引用里的路径有来源。 */
  readonly fileDirectory = STUB_FILE_DIRECTORY

  /**
   * @param ref - 除 `path` 之外的文件身份。
   * @returns 与 `storeFile()` 同源的绝对路径。
   */
  fileLocation(ref: Omit<FileAttachmentRef, 'path'>): string {
    return stubFileLocation(ref)
  }

  /**
   * @param _ref - 已校验的引用。
   * @param _data - 解码后的字节。
   */
  protected async store(_ref: ImageAttachmentRef, _data: Uint8Array): Promise<void> {}

  /**
   * @param _ref - 要读取的引用。
   * @returns 固定的 PNG 字节。
   */
  async read(_ref: ImageAttachmentRef): Promise<{ mediaType: 'image/png'; data: string }> {
    return { mediaType: 'image/png', data: 'AAAA' }
  }

  /**
   * @param _ref - 要检查的引用。
   * @returns 恒为 true。
   */
  async has(_ref: ImageAttachmentRef): Promise<boolean> {
    return true
  }

  /**
   * @param _ref - 已校验的文件引用。
   * @param _data - 解码后的字节。
   */
  protected async storeFile(_ref: FileAttachmentRef, _data: Uint8Array): Promise<void> {}

  /**
   * @param _ref - 要读取的文件引用。
   * @returns 固定的文本字节。
   */
  async readFile(_ref: FileAttachmentRef): Promise<{ mediaType: string; data: string }> {
    return { mediaType: 'text/plain', data: 'ZmlsZQ==' }
  }
}

/** 图片引用 id 的递增序号；同一用例里的引用各自不同。 */
let imageRefSeq = 0

/**
 * 造一张字节数固定、id 各不相同的图片引用。
 * @param bytes - 解码后的字节数，写进 `size`。
 * @param name - 可选的展示名。
 * @param pixels - 可选的像素宽高；给出时引用带 `width`/`height`。
 * @returns 形状完整的图片引用。
 */
function imageRef(bytes: number, name?: string, pixels?: { width: number; height: number }): ImageAttachmentRef {
  imageRefSeq += 1
  const sha256 = imageRefSeq.toString(16).padStart(64, '0')
  return {
    id: sha256,
    mediaType: 'image/png',
    size: bytes,
    sha256,
    ...(name === undefined ? {} : { name }),
    ...(pixels === undefined ? {} : { width: pixels.width, height: pixels.height }),
  }
}

/** 按引用声明的字节数返回内容、并记录每次读取的内存图片 provider。 */
class CountingAttachments extends AttachmentService {
  /** 按顺序记下每次 `read()` 的引用 id，用来证明哪些图片被读过。 */
  readonly reads: string[] = []

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx)
  }

  /** 桩不落盘；目录只用来让引用里的路径有来源。 */
  readonly fileDirectory = STUB_FILE_DIRECTORY

  /**
   * @param ref - 除 `path` 之外的文件身份。
   * @returns 与 `storeFile()` 同源的绝对路径。
   */
  fileLocation(ref: Omit<FileAttachmentRef, 'path'>): string {
    return stubFileLocation(ref)
  }

  /**
   * @param _ref - 已校验的引用。
   * @param _data - 解码后的字节。
   */
  protected async store(_ref: ImageAttachmentRef, _data: Uint8Array): Promise<void> {}

  /**
   * @param ref - 要读取的引用。
   * @returns 内容为 `ref.size` 个 0x41 字节的 PNG。
   */
  async read(ref: ImageAttachmentRef): Promise<{ mediaType: 'image/png'; data: string }> {
    this.reads.push(ref.id)
    return { mediaType: 'image/png', data: Buffer.alloc(ref.size, 0x41).toString('base64') }
  }

  /**
   * @param _ref - 要检查的引用。
   * @returns 恒为 true。
   */
  async has(_ref: ImageAttachmentRef): Promise<boolean> {
    return true
  }

  /**
   * @param _ref - 已校验的文件引用。
   * @param _data - 解码后的字节。
   */
  protected async storeFile(_ref: FileAttachmentRef, _data: Uint8Array): Promise<void> {}

  /**
   * @param _ref - 要读取的文件引用。
   * @returns 固定的文本字节。
   */
  async readFile(_ref: FileAttachmentRef): Promise<{ mediaType: string; data: string }> {
    return { mediaType: 'text/plain', data: 'ZmlsZQ==' }
  }
}

test('30) 图片总预算内：引用全部解析成内联字节，字节与存储一致', async () => {
  const app = await boot()
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const attachments = new CountingAttachments(app.ctx)
  const first = imageRef(4)
  const second = imageRef(6)
  await record.append('user/message', {
    content: '两张图',
    blocks: [
      { type: 'image', attachment: first },
      { type: 'text', text: '中间' },
      { type: 'image', attachment: second },
    ],
  })

  const built = await buildRequest({
    ctx: app.ctx,
    agentId: brandString<AgentId>('agent-1'),
    record,
    binding: { ...binding(app.recordId), imageBytesBudget: 10 },
    injected: [],
    scope: createScope(app.ctx, 'agent-1'),
    signal: new AbortController().signal,
  })

  // 总字节 10 恰好等于预算：不省略，两张都读。
  assert.deepEqual(attachments.reads, [first.id, second.id])
  assert.deepEqual(built.request.messages, [{
    role: 'user',
    content: [
      { type: 'image', mediaType: 'image/png', data: Buffer.alloc(4, 0x41).toString('base64') },
      { type: 'text', text: '中间' },
      { type: 'image', mediaType: 'image/png', data: Buffer.alloc(6, 0x41).toString('base64') },
    ],
  }])
})

test('30b) 没有显式图片预算时全部内联，不按默认上限静默省略', async () => {
  const app = await boot()
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const attachments = new CountingAttachments(app.ctx)
  const big = imageRef(8 * 1024 * 1024 + 1)
  const small = imageRef(4)
  await record.append('user/message', {
    content: '大图和小图',
    blocks: [
      { type: 'image', attachment: big },
      { type: 'image', attachment: small },
    ],
  })

  const built = await buildRequest({
    ctx: app.ctx,
    agentId: brandString<AgentId>('agent-1'),
    record,
    binding: binding(app.recordId),
    injected: [],
    scope: createScope(app.ctx, 'agent-1'),
    signal: new AbortController().signal,
  })

  assert.deepEqual(attachments.reads, [big.id, small.id])
  const [message] = built.request.messages
  assert.ok(message)
  assert.ok(Array.isArray(message.content))
  assert.equal(message.content.length, 2)
  assert.equal(message.content.every((block) => block.type === 'image'), true)
})

test('30c) 单条消息超过 20 张图片时显式拒绝，不静默省略', async () => {
  const app = await boot()
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  new CountingAttachments(app.ctx)
  const refs = Array.from({ length: 21 }, () => imageRef(4))
  await record.append('user/message', {
    content: '太多图',
    blocks: refs.map((ref) => ({ type: 'image' as const, attachment: ref })),
  })

  await assert.rejects(
    () => buildRequest({
      ctx: app.ctx,
      agentId: brandString<AgentId>('agent-1'),
      record,
      binding: binding(app.recordId),
      injected: [],
      scope: createScope(app.ctx, 'agent-1'),
      signal: new AbortController().signal,
    }),
    /TOO_MANY_IMAGES/,
  )
})

test('31) 超预算：从最后一张开始省略到预算内，只省略必要张数、占位形状固定', async () => {
  const app = await boot()
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const attachments = new CountingAttachments(app.ctx)
  const refs = [imageRef(4), imageRef(4), imageRef(4, 'screen.png'), imageRef(4)]
  await record.append('user/message', {
    content: '四张图',
    blocks: refs.map((ref) => ({ type: 'image' as const, attachment: ref })),
  })

  const built = await buildRequest({
    ctx: app.ctx,
    agentId: brandString<AgentId>('agent-1'),
    record,
    binding: { ...binding(app.recordId), imageBytesBudget: 8 },
    injected: [],
    scope: createScope(app.ctx, 'agent-1'),
    signal: new AbortController().signal,
  })

  // 前两张 8 字节刚好用满预算；只省略最后两张，第三张起是占位。
  const [message] = built.request.messages
  assert.ok(message)
  assert.deepEqual(message.content, [
    { type: 'image', mediaType: 'image/png', data: Buffer.alloc(4, 0x41).toString('base64') },
    { type: 'image', mediaType: 'image/png', data: Buffer.alloc(4, 0x41).toString('base64') },
    { type: 'text', text: '[image omitted: screen.png, 4 bytes, budget 8]' },
    { type: 'text', text: `[image omitted: ${refs[3]?.id}, 4 bytes, budget 8]` },
  ])
  // 读到第三张时累计已超预算，所以第四张不读字节。
  assert.deepEqual(attachments.reads, refs.slice(0, 3).map((ref) => ref.id))
  // 快照只存引用：既没有占位文本，也没有解析后的字节。
  const serialized = JSON.stringify(built.snapshot)
  assert.equal(serialized.includes('image omitted'), false)
  assert.equal(serialized.includes(Buffer.alloc(4, 0x41).toString('base64')), false)
})

test('32) 一张大图就超预算：后续图片不再读取，整轮日志与快照只有引用', async () => {
  const app = await boot()
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const attachments = new CountingAttachments(app.ctx)
  const big = imageRef(9)
  const small = imageRef(4)
  await record.append('user/message', {
    content: '大图',
    blocks: [
      { type: 'image', attachment: big },
      { type: 'image', attachment: small },
    ],
  })
  const llm = installLlm(app.ctx, [say('看到了')])
  const handle = await app.ctx.agents.create({
    driver: { ...binding(app.recordId), imageBytesBudget: 8 },
  })

  handle.send({ content: '开始' })
  await handle.whenIdle()

  // 第一张 9 字节就超额：只读了一张，第二张连字节都没读。
  assert.deepEqual(attachments.reads, [big.id])
  const [request] = llm.requests
  assert.ok(request)
  assert.deepEqual(request.messages[0], {
    role: 'user',
    content: [
      { type: 'text', text: `[image omitted: ${big.id}, 9 bytes, budget 8]` },
      { type: 'text', text: `[image omitted: ${small.id}, 4 bytes, budget 8]` },
    ],
  })
  // record 与 request/snapshot 里只有引用：占位与 base64 都不进日志。
  const log = JSON.stringify(record.events())
  assert.equal(log.includes('image omitted'), false)
  assert.equal(log.includes(Buffer.alloc(9, 0x41).toString('base64')), false)
  assert.equal(log.includes(Buffer.alloc(4, 0x41).toString('base64')), false)
  await handle.dispose()
})

test('33) imageBytesBudget 必须是正整数，坏值在写用户消息之前失败', async () => {
  const app = await boot()
  installLlm(app.ctx, [])
  const handle = await app.ctx.agents.create({
    driver: { ...binding(app.recordId), imageBytesBudget: 0 },
  })

  handle.send({ content: 'x' })
  await assert.rejects(handle.whenIdle(), /binding\.imageBytesBudget must be a positive integer/)
  assert.equal(handle.agent.phase, 'idle')
  assert.deepEqual(turnLog(app), [])
  await handle.dispose()

  const tokenHandle = await app.ctx.agents.create({
    driver: { ...binding(app.recordId), imageTokenBudget: 0 },
  })
  tokenHandle.send({ content: 'x' })
  await assert.rejects(tokenHandle.whenIdle(), /binding\.imageTokenBudget must be a positive integer/)
  assert.deepEqual(turnLog(app), [])
  await tokenHandle.dispose()
})

test('34) 有尺寸的图片按 token 预算省略：占位带 tokens，超出后不读字节', async () => {
  const app = await boot()
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const attachments = new CountingAttachments(app.ctx)
  const refs = [
    imageRef(4, 'a.png', { width: 512, height: 512 }),
    imageRef(4, 'b.png', { width: 512, height: 512 }),
    imageRef(4, 'c.png', { width: 512, height: 512 }),
  ]
  await record.append('user/message', {
    content: '三张图',
    blocks: refs.map((ref) => ({ type: 'image' as const, attachment: ref })),
  })

  const built = await buildRequest({
    ctx: app.ctx,
    agentId: brandString<AgentId>('agent-1'),
    record,
    // 字节预算故意压到 1：有尺寸的图片只消耗 token 预算，不该受它影响。
    binding: { ...binding(app.recordId), imageTokenBudget: 170, imageBytesBudget: 1 },
    injected: [],
    scope: createScope(app.ctx, 'agent-1'),
    signal: new AbortController().signal,
  })

  const [message] = built.request.messages
  assert.ok(message)
  assert.deepEqual(message.content, [
    { type: 'image', mediaType: 'image/png', data: Buffer.alloc(4, 0x41).toString('base64') },
    { type: 'image', mediaType: 'image/png', data: Buffer.alloc(4, 0x41).toString('base64') },
    { type: 'text', text: `[image omitted: c.png, ~85 tokens, budget 170 tokens]` },
  ])
  // 第三张在 token 判定时已超预算，连字节都不读。
  assert.deepEqual(attachments.reads, [refs[0]!.id, refs[1]!.id])
  const serialized = JSON.stringify(built.snapshot)
  assert.equal(serialized.includes('image omitted'), false)
  assert.equal(serialized.includes(Buffer.alloc(4, 0x41).toString('base64')), false)
})

test('35) 没有尺寸的图片回落到字节预算，两套预算互不占用', async () => {
  const app = await boot()
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const attachments = new CountingAttachments(app.ctx)
  const sized = imageRef(4, 'sized.png', { width: 512, height: 512 })
  const raw = imageRef(6, 'raw.png')
  const sizedSecond = imageRef(4, 'sized-2.png', { width: 512, height: 512 })
  await record.append('user/message', {
    content: '混合',
    blocks: [sized, raw, sizedSecond].map((ref) => ({ type: 'image' as const, attachment: ref })),
  })

  const input = {
    ctx: app.ctx,
    agentId: brandString<AgentId>('agent-1'),
    record,
    injected: [] as string[],
    scope: createScope(app.ctx, 'agent-1'),
    signal: new AbortController().signal,
  }
  // token 预算只放得下一张 85 token 的图；无尺寸的 6 字节图片由字节预算放行。
  const mixed = await buildRequest({
    ...input,
    binding: { ...binding(app.recordId), imageTokenBudget: 85, imageBytesBudget: 6 },
  })
  const [mixedMessage] = mixed.request.messages
  assert.ok(mixedMessage)
  assert.deepEqual(mixedMessage.content, [
    { type: 'image', mediaType: 'image/png', data: Buffer.alloc(4, 0x41).toString('base64') },
    { type: 'image', mediaType: 'image/png', data: Buffer.alloc(6, 0x41).toString('base64') },
    { type: 'text', text: '[image omitted: sized-2.png, ~85 tokens, budget 85 tokens]' },
  ])
  // 无尺寸的那张在第一遍读字节；有尺寸的那张判定时只估算，保留后才在重写时读。
  assert.deepEqual(attachments.reads, [raw.id, sized.id])

  // 反过来：token 预算一张都放不下时，有尺寸的按 token 省略、无尺寸的仍按字节判定。
  const tokenless = await buildRequest({
    ...input,
    binding: { ...binding(app.recordId), imageTokenBudget: 84, imageBytesBudget: 100 },
  })
  const [tokenlessMessage] = tokenless.request.messages
  assert.ok(tokenlessMessage)
  assert.deepEqual(tokenlessMessage.content, [
    { type: 'text', text: `[image omitted: sized.png, ~85 tokens, budget 84 tokens]` },
    { type: 'text', text: '[image omitted: raw.png, 6 bytes, budget 100]' },
    { type: 'text', text: `[image omitted: sized-2.png, ~85 tokens, budget 84 tokens]` },
  ])
})

test('36) 工具返回图片：tool/result 写回 blocks，下一步请求里是引用而不是内联字节', async () => {
  const app = await boot()
  const ref = imageRef(4, 'shot.png', { width: 640, height: 480 })
  app.ctx.tools.declare({
    name: 'screenshot',
    description: 'take a screenshot',
    parameters: { type: 'object' },
    execute() {
      return {
        content: '已截图',
        blocks: [
          { type: 'text' as const, text: '已截图' },
          { type: 'image' as const, attachment: ref },
        ],
      }
    },
  })
  const llm = installLlm(app.ctx, [
    [
      { type: 'tool-call', callId: 'c1', name: 'screenshot', arguments: '{}' },
      { type: 'done', finishReason: 'tool-calls' },
    ],
    say('看到了'),
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '截个图' })
  await handle.whenIdle()

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const result = record.events().find((event) => event.type === 'tool/result')
  assert.deepEqual((result?.data as { blocks?: unknown }).blocks, [
    { type: 'text', text: '已截图' },
    { type: 'image', attachment: ref },
  ])
  // 派生历史里 tool 消息带 blocks；下一步请求原样带着引用交给适配器（占位由适配器映射）。
  assert.deepEqual(record.deriveMessages().at(-2), {
    role: 'tool',
    callId: 'c1',
    content: '已截图',
    blocks: [{ type: 'text', text: '已截图' }, { type: 'image', attachment: ref }],
  })
  const second = llm.requests[1]?.messages ?? []
  const toolMessage = second.find((message) => message.role === 'tool')
  assert.ok(toolMessage)
  assert.deepEqual(toolMessage.content, [
    { type: 'text', text: '已截图' },
    { type: 'image', attachment: ref },
  ])
  // 日志里只有引用，没有 base64。
  assert.equal(JSON.stringify(record.events()).includes('"data":"'), false)
  await handle.dispose()
})

test('37) user 文件块不读字节、不占图片预算，组请求时变成 [file <name> at <path>] 文本占位', async () => {
  const app = await boot()
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const attachments = new CountingAttachments(app.ctx)
  const file = {
    id: 'f'.repeat(64),
    mediaType: 'text/plain',
    size: 5,
    sha256: 'f'.repeat(64),
    name: 'notes.txt',
    path: `/home/attachments/${'f'.repeat(64)}.txt`,
  }
  const image = imageRef(4, 'shot.png', { width: 512, height: 512 })
  await record.append('user/message', {
    content: '看文件',
    blocks: [
      { type: 'text', text: '看文件' },
      { type: 'file', attachment: file },
      { type: 'image', attachment: image },
    ],
  })

  const built = await buildRequest({
    ctx: app.ctx,
    agentId: brandString<AgentId>('agent-1'),
    record,
    binding: binding(app.recordId),
    injected: [],
    scope: createScope(app.ctx, 'agent-1'),
    signal: new AbortController().signal,
  })
  assert.deepEqual(built.request.messages, [{
    role: 'user',
    content: [
      { type: 'text', text: '看文件' },
      { type: 'text', text: `[file notes.txt at /home/attachments/${'f'.repeat(64)}.txt]` },
      { type: 'image', mediaType: 'image/png', data: Buffer.alloc(4, 0x41).toString('base64') },
    ],
  }])
  // 文件不读字节：只读图片；快照里也不复制文件内容。
  assert.deepEqual(attachments.reads, [image.id])
  assert.equal(JSON.stringify(built.snapshot).includes('notes.txt'), false)
})

test('38) provider-aware 估算：预算按 route.provider 的公式判定，header 记本步图片估算和', async () => {
  const app = await boot()
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  new CountingAttachments(app.ctx)
  // 512×512：OpenAI high = 85 + 170×1 = 255；Anthropic = ceil(512×512/750) = 350；
  // 未知 provider 回落 512 分块 × 85 = 85。
  const image = imageRef(4, 'square.png', { width: 512, height: 512 })
  await record.append('user/message', {
    content: '看图',
    blocks: [{ type: 'image', attachment: image }],
  })
  const inputFor = (provider: string) => ({
    ctx: app.ctx,
    agentId: brandString<AgentId>('agent-1'),
    record,
    binding: {
      ...binding(app.recordId),
      route: { provider, model: 'm' },
      imageTokenBudget: 255,
      imageBytesBudget: 1,
    },
    injected: [],
    scope: createScope(app.ctx, 'agent-1'),
    signal: new AbortController().signal,
  })

  const openai = await buildRequest(inputFor('openai'))
  assert.equal(openai.imageTokens, 255)
  assert.deepEqual(openai.request.messages.at(-1)?.content, [
    { type: 'image', mediaType: 'image/png', data: Buffer.alloc(4, 0x41).toString('base64') },
  ])
  const openaiHeader = requestHeader(openai.request, 1, openai.imageTokens)
  assert.equal(openaiHeader.provider, 'openai')
  assert.equal(openaiHeader.imageTokens, 255)

  // deepseek 复用同一套 OpenAI 兼容口径。
  assert.equal((await buildRequest(inputFor('deepseek'))).imageTokens, 255)

  // Anthropic 的 350 放不进 255 的预算：图片被省略，header 不写估算。
  const anthropic = await buildRequest(inputFor('anthropic'))
  assert.equal(anthropic.imageTokens, undefined)
  assert.equal(requestHeader(anthropic.request, 1, anthropic.imageTokens).imageTokens, undefined)
  assert.match(JSON.stringify(anthropic.request.messages), /image omitted/)

  // 未知 provider 回落到旧口径 85，放得下。
  const unknown = await buildRequest(inputFor('stub'))
  assert.equal(unknown.imageTokens, 85)

  // 走一轮真实 loop：`request/header` 里落本步估算和。
  app.ctx.llm.register('openai', () => ({
    async *stream() {
      yield { type: 'text-delta', text: '好' }
      yield { type: 'done', finishReason: 'stop' }
    },
  }))
  const fresh = app.ctx.records.create({ kind: 'memory' })
  const handle = await app.ctx.agents.create({
    driver: {
      ...binding(fresh.id),
      route: { provider: 'openai', model: 'm' },
      imageTokenBudget: 255,
      imageBytesBudget: 1,
    },
  })
  handle.send({ content: '再看', blocks: [{ type: 'image', attachment: image }] })
  await handle.whenIdle()
  const header = fresh.events()
    .filter((event) => event.type === 'request/header')
    .at(-1)?.data as { imageTokens?: number } | undefined
  assert.equal(header?.imageTokens, 255)
  await handle.dispose()
})

test('39) 回复流里的 image 事件经 ctx.attachments.put() 写成 assistant/message.blocks', async () => {
  const app = await boot()
  new CountingAttachments(app.ctx)
  const llm = installLlm(app.ctx, [
    [
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
      { type: 'text-delta', text: '图来了' },
      { type: 'done', finishReason: 'stop' },
    ],
    say('收到'),
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })
  handle.send({ content: '画一张' })
  await handle.whenIdle()

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const assistant = record.events().find((event) => event.type === 'assistant/message')
  const blocks = (assistant?.data as {
    blocks?: Array<{ type: string; text?: string; attachment?: ImageAttachmentRef }>
  } | undefined)?.blocks
  assert.ok(blocks, 'assistant/message 应带 blocks')
  assert.deepEqual(blocks.map((block) => block.type), ['text', 'image'])
  const ref = blocks[1]?.attachment
  assert.ok(ref, '图片块应带附件引用')
  assert.equal(ref.mediaType, 'image/png')
  assert.equal(ref.size, 3, "'AAAA' 解码为 3 字节")
  assert.match(ref.sha256, /^[0-9a-f]{64}$/)
  // 日志里只有引用，没有 base64。
  assert.equal(JSON.stringify(record.events()).includes('AAAA'), false)

  // 派生历史保留引用；下一请求把 assistant 的图片块原样带给适配器（适配器再
  // 映射成 `[image <id>]` 占位，见 openai/anthropic 的映射测试）。
  assert.deepEqual(record.deriveMessages().at(-1)?.blocks?.map((block) => block.type), ['text', 'image'])
  handle.send({ content: '继续' })
  await handle.whenIdle()
  const second = llm.requests[1]?.messages ?? []
  const assistantRequest = second.find((message) => message.role === 'assistant')
  assert.ok(assistantRequest !== undefined)
  assert.ok(Array.isArray(assistantRequest.content))
  const content = assistantRequest.content as Array<{ type: string; attachment?: ImageAttachmentRef }>
  assert.deepEqual(content.map((block) => block.type), ['text', 'image'])
  assert.deepEqual(content[1]?.attachment, ref)
  await handle.dispose()
})

test('40) 图片/文件请求可从 record 深等重建：预算与保留张数写进日志，字节由回放映射提供', async () => {
  const app = await boot()
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const attachments = new CountingAttachments(app.ctx)
  const first = imageRef(4, 'first.png', { width: 512, height: 512 })
  const second = imageRef(6, 'second.png', { width: 512, height: 512 })
  const file = {
    id: 'f'.repeat(64),
    mediaType: 'text/plain',
    size: 5,
    sha256: 'f'.repeat(64),
    name: 'notes.txt',
    path: `/home/attachments/${'f'.repeat(64)}.txt`,
  }
  await record.append('user/message', {
    content: '看图与文件',
    blocks: [
      { type: 'text', text: '看图与文件' },
      { type: 'image', attachment: first },
      { type: 'file', attachment: file },
      { type: 'image', attachment: second },
    ],
  })

  const built = await buildRequest({
    ctx: app.ctx,
    agentId: brandString<AgentId>('agent-1'),
    record,
    binding: { ...binding(app.recordId), imageTokenBudget: 85 },
    injected: [],
    scope: createScope(app.ctx, 'agent-1'),
    signal: new AbortController().signal,
  })
  // 未知 provider 回落 85 tokens/张；预算 85 只留第一张，第二张换成占位。
  assert.equal(built.imageTokens, 85)
  assert.equal(built.snapshot.imageKept, 1)
  assert.deepEqual(built.imageBudget, { tokens: 85, bytes: 8 * 1024 * 1024 })
  assert.match(
    JSON.stringify(built.request.messages),
    /\[image omitted: second\.png, ~85 tokens, budget 85 tokens\]/,
  )
  await record.append('request/header', requestHeader(built.request, 1, built.imageTokens, built.imageBudget))
  await record.append('request/snapshot', requestSnapshotEvent(record, built, 1))

  const images = new Map<string, StoredImage>([[first.id, await attachments.read(first)]])
  const replayed = replayRequests(record.events(), { images })
  assert.equal(replayed.length, 1)
  // 重建与实发逐字段相等：内联字节、占位文本、文件占位、预算与路由。
  assert.deepEqual(replayed[0]?.request, built.request)
  // 日志里只有引用，没有 base64。
  assert.equal(JSON.stringify(record.events()).includes('"data":"'), false)
})

test('41) 请求构造失败：失败步写 step/end 终态，成功步形状不变', async () => {
  const app = await boot()
  app.ctx.tools.declare({
    name: 'read',
    description: 'read a file',
    parameters: { type: 'object' },
    execute() {
      return { content: 'ok' }
    },
  })
  installLlm(app.ctx, [say('第一轮完成')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '第一轮' })
  await handle.whenIdle()

  // 第二轮组装时出现同名工具 schema，context.assemble 在 buildRequest 里抛错。
  app.ctx.context.registerToolSchemas({
    name: 'dup',
    schemas: () => [{ name: 'read', description: 'dup', parameters: { type: 'object' } }],
  })
  handle.send({ content: '第二轮' })
  await assert.rejects(handle.whenIdle(), /duplicate tool schema "read"/)

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const events = record.events()
  const stepEnds = events.filter((event) => event.type === 'step/end')
  // 成功步与旧形状逐字一致。
  assert.deepEqual(stepEnds[0]?.data, { index: 1, toolCalls: 0 })
  // 失败步有失败终态；错误与 assemble 抛出的文本一致。step 序号按轮重置，
  // 所以第二轮失败步仍是 index 1（不是跨轮累计的 2）。
  assert.deepEqual(stepEnds[1]?.data, {
    index: 1,
    toolCalls: 0,
    outcome: 'failed',
    error: 'duplicate tool schema "read" from sources "input.tools" and "dup"',
  })
  // 失败步没有写出请求日志，但整轮仍以 turn/end 收尾。
  assert.equal(events.filter((event) => event.type === 'request/header').length, 1)
  assert.deepEqual(events.at(-1)?.data, { steps: 1, outcome: 'failed' })
  await handle.dispose()
})

test('42) 快照只存非派生输入：10 步工具轮的快照总字节有硬上限', async () => {
  const app = await boot()
  app.ctx.tools.declare({
    name: 'read',
    description: 'read a file',
    parameters: { type: 'object' },
    execute() {
      return { content: 'ok' }
    },
  })
  const scripts: Step[][] = Array.from({ length: 9 }, (_, index): Step[] => [
    { type: 'tool-call', callId: `c${index}`, name: 'read', arguments: '{}' },
    { type: 'done', finishReason: 'tool-calls' },
  ])
  scripts.push(say('完成'))
  installLlm(app.ctx, scripts)
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '跑十步' })
  await handle.whenIdle()

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const snapshots = record.events().filter((event) => event.type === 'request/snapshot')
  assert.equal(snapshots.length, 10, '每步一条 request/snapshot')
  const withContent = snapshots.filter(
    (event) => (event.data as RequestSnapshotEvent).snapshot !== undefined,
  )
  assert.equal(withContent.length, 1, '非派生输入未变时只写一份内容，其余只写 hash')
  const bytes = snapshots.reduce(
    (sum, event) => sum + Buffer.byteLength(JSON.stringify(event), 'utf8'),
    0,
  )
  // 夹具标定上限：一份非派生输入 + 9 条 hash 约 1.5 KiB；退回「每步复制历史」会远超 4 KiB。
  assert.ok(bytes <= 4 * 1024, `request/snapshot total bytes ${bytes} exceeds 4096`)
  await handle.dispose()
})

test('44) error/aborted 终止事件带的 usage 落进 assistant/attempt', async () => {
  const app = await boot()
  installLlm(app.ctx, [
    [{
      type: 'error',
      code: 'PROVIDER_ERROR',
      message: 'boom',
      usage: { inputTokens: 3, outputTokens: 2 },
    }],
    [{
      type: 'aborted',
      code: 'ABORTED',
      message: 'stop',
      usage: { inputTokens: 5, outputTokens: 1 },
    }],
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '第一轮' })
  await assert.rejects(handle.whenIdle(), /boom/)
  handle.send({ content: '第二轮' })
  await assert.rejects(handle.whenIdle(), /aborted/)

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const attempts = record.events()
    .filter((event) => event.type === 'assistant/attempt')
    .map((event) => event.data as Record<string, unknown>)
  assert.equal(attempts.length, 2)
  // 两次都是以终止事件作为唯一事件：没有非终止事件，只记 durationMs。
  assert.equal(attempts[0]?.firstTokenMs, undefined)
  assert.deepEqual(attemptWithoutTiming(attempts[0]), {
    step: 1,
    attempt: 1,
    provider: ROUTE.provider,
    model: ROUTE.model,
    outcome: 'failed',
    error: 'PROVIDER_ERROR: boom',
    usage: { inputTokens: 3, outputTokens: 2 },
  })
  assert.equal(attempts[1]?.firstTokenMs, undefined)
  assert.deepEqual(attemptWithoutTiming(attempts[1]), {
    step: 1,
    attempt: 1,
    provider: ROUTE.provider,
    model: ROUTE.model,
    outcome: 'cancelled',
    error: 'ABORTED: stop',
    usage: { inputTokens: 5, outputTokens: 1 },
  })
  await handle.dispose()
})

test('45) fallback 后 attempt 记录真实目标：先主 provider 失败，再记 backup 的模型与用量', async () => {
  const app = await boot()
  // 主 provider 每次都以可重试的 PROVIDER_ERROR 失败；backup 成功并带回 usage。
  app.ctx.llm.register(ROUTE.provider, () => ({
    async *stream(): AsyncGenerator<StreamEvent> {
      throw new Error('primary down')
    },
  }))
  app.ctx.llm.register('backup', () => ({
    async *stream(): AsyncGenerator<StreamEvent> {
      yield { type: 'text-delta', text: '备用回了' }
      yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 7, outputTokens: 2 } }
    },
  }))
  app.ctx.llm.configure(ROUTE.provider, { policy: { fallback: [{ provider: 'backup', model: 'backup-1' }] } })
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '走 fallback' })
  await handle.whenIdle()

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const attempts = record.events()
    .filter((event) => event.type === 'assistant/attempt')
    .map((event) => event.data as Record<string, unknown>)
  assert.equal(attempts.length, 2, '每一次真实调用各一条 attempt')
  // 主 provider 一上来就抛错：没有事件，只记 durationMs；backup 吐了文本，
  // 所以它的 attempt 带 firstTokenMs。
  assert.equal(attempts[0]?.firstTokenMs, undefined)
  assert.equal(typeof attempts[1]?.firstTokenMs, 'number')
  assert.deepEqual(attemptWithoutTiming(attempts[0]), {
    step: 1,
    attempt: 1,
    provider: ROUTE.provider,
    model: ROUTE.model,
    outcome: 'failed',
    error: 'PROVIDER_ERROR: provider "stub" failed: primary down',
  })
  assert.deepEqual(attemptWithoutTiming(attempts[1]), {
    step: 1,
    attempt: 2,
    provider: 'backup',
    model: 'backup-1',
    outcome: 'completed',
    usage: { inputTokens: 7, outputTokens: 2 },
  })
  assert.deepEqual(turnLog(app), ['user/message:走 fallback', 'assistant/message:备用回了'])
  await handle.dispose()
})
/**
 * 检查点失败注入：每个屏障都必须在模型请求/工具正文/下一步之前失败关闭。
 * 没有持久化服务时 loop 不 flush；这里用 `ctx.provide` 挂一个可失败的 fake。
 * @param app - 已启动应用。
 * @param failingAt - 第几次 flush 失败（1 起）。
 * @returns 调用次数观察面。
 */
function fakePersistence(app: Booted, failingAt: Set<number>): { calls: number } {
  const state = { calls: 0 }
  app.ctx.provide('sessionPersistence', {
    async flush(): Promise<void> {
      state.calls += 1
      if (failingAt.has(state.calls)) throw new Error('disk full')
    },
  })
  return state
}

/** 一轮「模型要调用一次工具、下一轮再回复」的脚本。 */
function toolRound(name = 'read', callId = 'call-1'): Step[] {
  return [
    { type: 'tool-call', callId, name, arguments: '{}' },
    { type: 'done', finishReason: 'tool-calls' },
  ]
}

test('43) 检查点：模型请求前 flush 失败 → 不发请求、本轮失败、记录失败屏障', async () => {
  const app = await boot()
  let toolRuns = 0
  app.ctx.tools.declare({
    name: 'read',
    description: 'read',
    parameters: { type: 'object' },
    execute() {
      toolRuns += 1
      return { content: 'ok' }
    },
  })
  const llm = installLlm(app.ctx, [toolRound()])
  fakePersistence(app, new Set([1]))
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })
  handle.send({ content: '开始' })
  await handle.whenIdle().catch(() => {})
  const record = app.ctx.records.get(app.recordId)!
  const events = record.events()
  // 提交点已经在 append() 上：屏障失败当场抛出，不再写 checkpoint/failed。
  assert.equal(events.some((event) => event.type === 'checkpoint/failed'), false)
  assert.equal(events.some((event) => event.type === 'request/header'), false)
  assert.equal(llm.requests.length, 0)
  assert.equal(toolRuns, 0)
  assert.equal((events.find((event) => event.type === 'turn/end')?.data as { outcome: string }).outcome, 'failed')
  assert.match(app.errors.join('\n'), /checkpoint flush failed before step/)
  await handle.dispose()
})

test('44) 检查点：请求构造后落盘失败 → 有 request/header 但模型未调用', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [say('不该出现')])
  fakePersistence(app, new Set([2]))
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })
  handle.send({ content: '开始' })
  await handle.whenIdle().catch(() => {})
  const record = app.ctx.records.get(app.recordId)!
  const events = record.events()
  assert.equal(events.some((event) => event.type === 'request/header'), true)
  assert.equal(events.some((event) => event.type === 'request/snapshot'), true)
  assert.equal(llm.requests.length, 0)
  assert.equal(events.some((event) => event.type === 'checkpoint/failed'), false)
  const stepEnd = events.find((event) => event.type === 'step/end')
  assert.equal((stepEnd?.data as { outcome: string }).outcome, 'failed')
  assert.equal(events.some((event) => event.type === 'assistant/message'), false)
  await handle.dispose()
})

test('45) 检查点：工具正文前落盘失败 → 调用已记录但工具未执行', async () => {
  const app = await boot()
  let toolRuns = 0
  app.ctx.tools.declare({
    name: 'read',
    description: 'read',
    parameters: { type: 'object' },
    execute() {
      toolRuns += 1
      return { content: 'ok' }
    },
  })
  const llm = installLlm(app.ctx, [toolRound(), say('继续')])
  fakePersistence(app, new Set([3]))
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })
  handle.send({ content: '开始' })
  await handle.whenIdle().catch(() => {})
  const record = app.ctx.records.get(app.recordId)!
  const events = record.events()
  assert.equal(llm.requests.length, 1)
  assert.equal(toolRuns, 0)
  assert.equal(events.some((event) => event.type === 'tool/result'), false)
  assert.equal(events.some((event) => event.type === 'checkpoint/failed'), false)
  const assistant = events.find((event) => event.type === 'assistant/message')
  assert.equal(((assistant?.data as { toolCalls?: unknown[] }).toolCalls ?? []).length, 1)

  // 同进程继续：下一轮开始前补 unknown 结果，派生历史有配对的 tool 消息。
  handle.send({ content: '继续' })
  await handle.whenIdle()
  const unknown = record.events().find((event) => event.type === 'tool/result')
  assert.match((unknown?.data as { content: string }).content, /^TOOL_OUTCOME_UNKNOWN:/)
  assert.equal((unknown?.data as { isError?: boolean }).isError, true)
  assert.equal(llm.requests.length, 2)
  assert.equal(llm.requests[1]!.messages.some((message) => message.role === 'tool'), true)
  await handle.dispose()
})

test('46) 正常路径：检查点不写额外事件，单轮行为不变', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [say('你好')])
  const persistence = fakePersistence(app, new Set())
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })
  handle.send({ content: '你好' })
  await handle.whenIdle()
  assert.equal(llm.requests.length, 1)
  assert.deepEqual(app.errors, [])
  assert.deepEqual(turnLog(app), ['user/message:你好', 'assistant/message:你好'])
  assert.equal(persistence.calls, 2) // step + request；没有工具屏障
  const events = app.ctx.records.get(app.recordId)!.events()
  assert.equal(events.some((event) => event.type === 'checkpoint/failed'), false)
  assert.equal(events.some((event) => event.type === 'tool/result'), false)
  await handle.dispose()
})

/** 一步的输入估算：`request/header` 上由 loop 写入的那三个字段。 */
interface HeaderEstimate {
  /** 本步输入估算总量。 */
  readonly estimatedInputTokens: number
  /** 估算分项。 */
  readonly estimate: {
    readonly text: number
    readonly files: number
    readonly tools: number
    readonly images: number
    readonly unknownImages: number
    readonly total: number
  }
  /** 估算的分母；模型能力没有声明窗口时省略。 */
  readonly contextWindow?: number
}

test('47) 每步写输入估算：total 等于分项和，窗口只来自模型能力，图片按本次总量计入', async () => {
  const app = await boot()
  installLlm(app.ctx, [say('一'), say('二')])

  /** 读出某个 record 的每步估算字段。 */
  const estimates = (id: RecordId): HeaderEstimate[] => {
    const record = app.ctx.records.get(id)
    assert.ok(record, 'bound record should still be registered')
    return record.events()
      .filter((event) => event.type === 'request/header')
      .map((event) => event.data as unknown as HeaderEstimate)
  }

  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })
  handle.send({ content: '你好' })
  await handle.whenIdle()

  const first = estimates(app.recordId)[0]
  assert.ok(first, '一步正常请求应写出估算')
  assert.equal(first.estimatedInputTokens, first.estimate.total)
  assert.equal(
    first.estimate.total,
    first.estimate.text + first.estimate.files + first.estimate.tools + first.estimate.images,
  )
  assert.ok(first.estimate.text > 0, '正文要计入文本分项')
  // register 路径没有模型能力：不编分母。
  assert.equal('contextWindow' in first, false)
  await handle.dispose()

  // 模型能力声明窗口时，header 用同一个数字作分母。
  app.ctx.llm.mountProvider(
    {
      id: 'cap',
      resolveModel: async (input) => ({ id: input.model, contextWindow: 8_192 }),
    },
    () => ({
      async *stream() {
        yield { type: 'text-delta' as const, text: '好' }
        yield { type: 'done' as const, finishReason: 'stop' as const }
      },
    }),
  )
  const capped = app.ctx.records.create({ kind: 'memory' })
  const cappedHandle = await app.ctx.agents.create({
    driver: { ...binding(capped.id), route: { provider: 'cap', model: 'cap-1' } },
  })
  cappedHandle.send({ content: '带窗口' })
  await cappedHandle.whenIdle()
  const cappedHeader = estimates(capped.id).at(-1)
  assert.equal(cappedHeader?.contextWindow, 8_192)
  assert.equal(cappedHeader?.estimatedInputTokens, cappedHeader?.estimate.total)
  await cappedHandle.dispose()

  // 图片请求：`images` 就是 buildRequest 给出的本步图片估算总量，不是每张。
  new CountingAttachments(app.ctx)
  const image = imageRef(4, 'square.png', { width: 512, height: 512 })
  const imaged = app.ctx.records.create({ kind: 'memory' })
  const imageHandle = await app.ctx.agents.create({ driver: binding(imaged.id) })
  imageHandle.send({ content: '看图', blocks: [{ type: 'image', attachment: image }] })
  await imageHandle.whenIdle()
  const imageHeader = estimates(imaged.id).at(-1)
  // stub provider 回落到 512 分块口径：512×512 的一张图 = 85。
  assert.equal(imageHeader?.estimate.images, 85)
  assert.equal(imageHeader?.estimate.unknownImages, 0)
  assert.equal(imageHeader?.estimatedInputTokens, imageHeader?.estimate.total)
  await imageHandle.dispose()
})

test('48) done.reasoning 落进 assistant/message.blocks，下一步请求从历史回放推理块', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [
    [
      { type: 'text-delta', text: '答案' },
      {
        type: 'done',
        finishReason: 'stop',
        reasoning: [
          { type: 'reasoning', text: '先想', signature: 'sig-1' },
          { type: 'reasoning', text: '再想' },
        ],
      },
    ],
    say('收到'),
  ])
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '问题' })
  await handle.whenIdle()

  const assistant = record.events().find((event) => event.type === 'assistant/message')
  assert.deepEqual((assistant?.data as { blocks?: unknown }).blocks, [
    { type: 'reasoning', text: '先想', signature: 'sig-1' },
    { type: 'reasoning', text: '再想' },
    { type: 'text', text: '答案' },
  ])

  // 第二轮请求从 record 重新派生历史：assistant 消息按块数组回放这些推理块。
  handle.send({ content: '继续' })
  await handle.whenIdle()
  const second = llm.requests[1]?.messages ?? []
  assert.deepEqual(second[1], {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: '先想', signature: 'sig-1' },
      { type: 'reasoning', text: '再想' },
      { type: 'text', text: '答案' },
    ],
  })
  await handle.dispose()
})

test('49) finishReason=length 且带 tool calls 时不执行工具、不写 toolCalls，step/end 失败并收 failed', async () => {
  const app = await boot()
  let executed = 0
  app.ctx.tools.declare({
    name: 'read',
    description: 'read a path',
    parameters: { type: 'object' },
    execute() {
      executed += 1
      return { content: 'ok' }
    },
  })
  installLlm(app.ctx, [[
    { type: 'text-delta', text: '想读文件' },
    { type: 'tool-call', callId: 'c1', name: 'read', arguments: '{}' },
    { type: 'done', finishReason: 'length' },
  ]])
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '读' })
  await assert.rejects(handle.whenIdle(), /truncated \(finishReason=length\)/)

  const events = record.events()
  assert.equal(executed, 0, '被截断的工具调用不执行')
  assert.equal(events.some((event) => event.type === 'tool/result'), false)
  // 已产出的文本保留在一条不带 toolCalls 的 assistant 里；纯文本回复不写 blocks。
  const assistants = events.filter((event) => event.type === 'assistant/message')
  assert.equal(assistants.length, 1)
  assert.equal((assistants[0]?.data as { toolCalls?: unknown }).toolCalls, undefined)
  assert.equal((assistants[0]?.data as { content?: unknown }).content, '想读文件')
  assert.equal((assistants[0]?.data as { blocks?: unknown }).blocks, undefined)
  const stepEnd = events.find((event) => event.type === 'step/end')
  assert.deepEqual(stepEnd?.data, {
    index: 1,
    toolCalls: 0,
    outcome: 'failed',
    error: 'model output truncated (finishReason=length) before tool calls completed',
  })
  const turnEnd = events.find((event) => event.type === 'turn/end')
  assert.equal((turnEnd?.data as { outcome?: string }).outcome, 'failed')
  await handle.dispose()
})

test('50) finishReason=length 但没有工具调用时正常结束', async () => {
  const app = await boot()
  installLlm(app.ctx, [[
    { type: 'text-delta', text: '被截断的正文' },
    { type: 'done', finishReason: 'length' },
  ]])
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '写长文' })
  await handle.whenIdle()

  assert.deepEqual(turnLog(app), [
    'user/message:写长文',
    'assistant/message:被截断的正文',
  ])
  const stepEnd = record.events().find((event) => event.type === 'step/end')
  assert.deepEqual(stepEnd?.data, { index: 1, toolCalls: 0 })
  const turnEnd = record.events().find((event) => event.type === 'turn/end')
  assert.deepEqual(turnEnd?.data, { steps: 1, outcome: 'completed' })
  await handle.dispose()
})

/** provider 的上下文窗口终止事件原文；只应出现在 log-only 字段里。 */
const CONTEXT_WINDOW_RAW = 'prompt is too long: 210000 tokens > 200000 tokens'

test('C15) 溢出重试的 loop 侧形态：监听方返回 true 时重试一次，注入与信号复用，重放逐字段相等', async () => {
  const app = await boot()
  const llm = installLlm(app.ctx, [
    [{ type: 'error', code: 'CONTEXT_WINDOW', message: CONTEXT_WINDOW_RAW }],
    say('救回来了'),
  ])
  let beforeStep: unknown
  app.ctx.on('loop/before-step', (payload) => {
    beforeStep = payload
  })
  const overflows: Array<{ readonly step: number; readonly turn: number; readonly code: string; readonly message: string }> = []
  app.ctx.on('loop/context-overflow', (payload) => {
    overflows.push({
      step: payload.step,
      turn: payload.turn,
      code: payload.failure.code,
      message: payload.failure.message,
    })
    // 监听方只返回 true、不写任何事件：这里断言 loop 侧的重试契约，真实压缩的
    // 端到端由 integration 测试覆盖，loop 测试不 import 压缩包。
    return true
  })
  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.inject({ content: '工作区备注' })
  handle.send({ content: '撑爆一次' })
  await handle.whenIdle()

  // before-step 带本步材料，一次 step 只发一次。
  assert.equal(record.events().filter((event) => event.type === 'request/header').length, 2)
  const payload = beforeStep as {
    record: { id: string }
    step: number
    turn: number
    route: { provider: string; model: string }
    signal: AbortSignal
  }
  assert.equal(String(payload.record.id), String(app.recordId))
  assert.equal(payload.step, 1)
  assert.equal(payload.turn, 1)
  assert.deepEqual(payload.route, { provider: ROUTE.provider, model: ROUTE.model })
  assert.equal(typeof payload.signal.aborted, 'boolean')

  // 溢出事件只发一次，带稳定码与 provider 原文（日志/恢复用，不上用户面）。
  assert.deepEqual(overflows, [{
    step: 1,
    turn: 1,
    code: 'CONTEXT_WINDOW',
    message: CONTEXT_WINDOW_RAW,
  }])
  assert.deepEqual(app.errors, [])

  // 日志形态：一次 step 里两条 header/snapshot/attempt，attempt 号递增。
  const events = record.events()
  assert.deepEqual(events.map((event) => event.type), [
    'turn/start',
    'user/message',
    'step/start',
    'request/header',
    'request/snapshot',
    'assistant/attempt',
    'request/header',
    'request/snapshot',
    'assistant/attempt',
    'assistant/message',
    'step/end',
    'turn/end',
  ])
  const attempts = events
    .filter((event) => event.type === 'assistant/attempt')
    .map((event) => event.data as Record<string, unknown>)
  assert.equal(
    events.some((event) => event.type === 'compaction/checkpoint'),
    false,
    '监听方只返回 true，不写检查点；检查点行为由 integration 测试覆盖',
  )
  assert.deepEqual(attempts.map((attempt) => attempt.attempt), [1, 2])
  assert.equal(attempts[0]?.outcome, 'failed')
  assert.equal(attempts[1]?.outcome, 'completed')
  assert.deepEqual(events.at(-1)?.data, { steps: 1, outcome: 'completed' })

  // 注入只取一次、controller 复用：两次真实调用的信号是同一个对象，注入都在。
  assert.equal(llm.requests.length, 2)
  assert.equal(llm.signals.length, 2)
  assert.equal(llm.signals[0], llm.signals[1])
  assert.deepEqual(llm.requests[0]?.messages, llm.requests[1]?.messages)
  assert.equal(
    llm.requests[1]?.messages.filter((message) => message.content === '工作区备注').length,
    1,
    '重试不再次 takeInjected()',
  )
  // 每一步都能从 record 逐字段重建。
  const replayed = replayRequests(record.events())
  assert.equal(replayed.length, 2)
  assert.deepEqual(replayed[0]?.request, llm.requests[0])
  assert.deepEqual(replayed[1]?.request, llm.requests[1])
  await handle.dispose()
})

test('C16) 溢出救不回的 loop 侧契约：false/无监听方不重试，true 只重试一次，用户面稳定文本', async () => {
  const rawFirst = `${CONTEXT_WINDOW_RAW} (first)`
  const rawSecond = `${CONTEXT_WINDOW_RAW} (second)`
  const scenarios: Array<{
    readonly label: string
    readonly listener?: () => boolean
    readonly requests: number
  }> = [
    { label: '没有监听方', requests: 1 },
    { label: '监听方返回 false', listener: () => false, requests: 1 },
    { label: '监听方每次返回 true', listener: () => true, requests: 2 },
  ]
  for (const scenario of scenarios) {
    const app = await boot()
    const llm = installLlm(app.ctx, [
      [{ type: 'error', code: 'CONTEXT_WINDOW', message: rawFirst }],
      [{ type: 'error', code: 'CONTEXT_WINDOW', message: rawSecond }],
    ])
    let overflowCalls = 0
    if (scenario.listener !== undefined) {
      const listener = scenario.listener
      app.ctx.on('loop/context-overflow', () => {
        overflowCalls += 1
        return listener()
      })
    }
    const record = app.ctx.records.get(app.recordId)
    assert.ok(record)
    const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

    handle.send({ content: '撑爆两次' })
    await assert.rejects(handle.whenIdle(), (error: unknown) => {
      assert.equal(
        error instanceof Error ? error.message : String(error),
        CONTEXT_WINDOW_FAILURE_TEXT,
        scenario.label,
      )
      return true
    }, scenario.label)

    // 只有监听方返回 true 才重试一次；false 与没有监听方都不重试。
    assert.equal(llm.requests.length, scenario.requests, scenario.label)
    // 同一 step 只发一次溢出事件：第二次失败不再问监听方。
    assert.equal(overflowCalls, scenario.listener === undefined ? 0 : 1, scenario.label)

    const events = record.events()
    const attempts = events
      .filter((event) => event.type === 'assistant/attempt')
      .map((event) => event.data as Record<string, unknown>)
    assert.equal(attempts.length, scenario.requests, scenario.label)
    for (const [index, attempt] of attempts.entries()) {
      assert.equal(attempt.outcome, 'failed', scenario.label)
      assert.equal(attempt.error, `${CONTEXT_WINDOW_FAILURE_CODE}: ${CONTEXT_WINDOW_FAILURE_TEXT}`, scenario.label)
      assert.equal(attempt.errorDetail, index === 0 ? rawFirst : rawSecond, scenario.label)
    }
    // step/end 只写一次，且与 attempt.error 同形；provider 原文不在这两处。
    const stepEnds = events.filter((event) => event.type === 'step/end')
    assert.equal(stepEnds.length, 1, scenario.label)
    assert.deepEqual(stepEnds[0]?.data, {
      index: 1,
      toolCalls: 0,
      outcome: 'failed',
      error: `${CONTEXT_WINDOW_FAILURE_CODE}: ${CONTEXT_WINDOW_FAILURE_TEXT}`,
    }, scenario.label)
    assert.equal(events.at(-1)?.type, 'turn/end')
    assert.equal((events.at(-1)?.data as { outcome?: string }).outcome, 'failed')
    // 实时用户面（host 透传 agent/error 的 message）只有稳定文本。
    assert.deepEqual(app.errors, [CONTEXT_WINDOW_FAILURE_TEXT], scenario.label)
    assert.equal(app.errors.join('\n').includes('prompt is too long'), false, scenario.label)
    await handle.dispose()
  }
})

/**
 * 给一条快照事件塞进已删除的嵌套字段，模拟旧格式日志。
 * @param events - 当前格式的事件。
 * @returns 带 `snapshot.compacted` 的副本。
 */
function withLegacyCompacted(events: readonly RecordEvent[]): RecordEvent[] {
  return events.map((event) => {
    if (event.type !== 'request/snapshot') return event
    const data = event.data as RequestSnapshotEvent
    if (data.snapshot === undefined) return event
    return {
      ...event,
      data: {
        ...data,
        snapshot: { ...data.snapshot, compacted: [{ role: 'user', content: '[old snapshot]' }] },
      },
    } as unknown as RecordEvent
  })
}

test('C40) replayRequests 入口拒绝旧快照的嵌套 snapshot.compacted（内存 record 与 fork 前缀同样）', async () => {
  const app = await boot()
  installLlm(app.ctx, [say('好')])
  const handle = await app.ctx.agents.create({ driver: binding(app.recordId) })

  handle.send({ content: '一条普通请求' })
  await handle.whenIdle()

  const record = app.ctx.records.get(app.recordId)
  assert.ok(record)
  const events = record.events()
  // 当前格式正常回放。
  assert.equal(replayRequests(events).length, 1)
  // 内存 record 来源：旧字段在入口报错，不忽略、不重放。
  assert.throws(() => replayRequests(withLegacyCompacted(events)), /snapshot\.compacted/)
  // fork 前缀（seq 不重编号）同样经过入口检查。
  const child = record.fork({ kind: 'memory' })
  assert.throws(() => replayRequests(withLegacyCompacted(child.events())), /snapshot\.compacted/)
  await handle.dispose()
})

