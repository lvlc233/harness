/**
 * trace 投影的契约测试：正常多步轮、失败尝试、未闭合 span、callId 配对、
 * 时间推算、读取真实会话文件、CLI 用的文本树，以及旧格式日志与缺生命周期
 * 事实的显式报错。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RecordEvent } from '@new-harness/record'
import { SESSION_FORMAT_VERSION } from '@new-harness/session-persistence-jsonl'
import { buildTrace, readTrace, renderTrace } from '../src/index.ts'

/**
 * 造一个事件；`time` 缺省按 seq 放大成整数，便于断言时长。
 * @param seq - 序号。
 * @param type - 类型。
 * @param data - 负载。
 * @param time - epoch 毫秒。
 * @returns 事件。
 */
function event(seq: number, type: string, data: unknown, time: number = seq * 100): RecordEvent {
  return { seq, time, type, data } as unknown as RecordEvent
}

/**
 * 造一个没有 `time` 的事件，用来验证时间推算。
 * @param seq - 序号。
 * @param type - 类型。
 * @param data - 负载。
 * @returns 事件。
 */
function timeless(seq: number, type: string, data: unknown): RecordEvent {
  return { seq, type, data } as unknown as RecordEvent
}

/** 一轮：两个 step，第一步一次工具调用，第二步收尾。 */
const TWO_STEP_TURN: readonly RecordEvent[] = [
  event(0, 'turn/start', { input: 'do it' }, 0),
  event(1, 'user/message', { content: 'do it' }, 10),
  event(2, 'step/start', { index: 1 }, 20),
  event(3, 'request/header', {
    step: 1,
    provider: 'deepseek',
    model: 'deepseek-chat',
    tools: ['read'],
  }, 30),
  event(4, 'assistant/attempt', {
    step: 1,
    attempt: 1,
    provider: 'deepseek',
    model: 'deepseek-chat',
    outcome: 'completed',
    usage: { inputTokens: 10, outputTokens: 2 },
  }, 130),
  event(5, 'assistant/message', {
    content: '',
    toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }],
  }, 135),
  event(6, 'tool/result', { callId: 'c1', content: 'hello' }, 160),
  event(7, 'step/end', { index: 1, toolCalls: 1 }, 165),
  event(8, 'step/start', { index: 2 }, 170),
  event(9, 'request/header', { step: 2, provider: 'deepseek', model: 'deepseek-chat' }, 175),
  event(10, 'assistant/attempt', {
    step: 2,
    attempt: 1,
    provider: 'deepseek',
    model: 'deepseek-chat',
    outcome: 'completed',
    usage: { inputTokens: 12, outputTokens: 3 },
  }, 370),
  event(11, 'assistant/message', { content: 'done' }, 372),
  event(12, 'step/end', { index: 2, toolCalls: 0 }, 375),
  event(13, 'turn/end', { steps: 2, outcome: 'completed' }, 380),
]

test('1) 正常两 step 轮：父子、时长、状态与计数', () => {
  const turns = buildTrace(TWO_STEP_TURN)
  assert.equal(turns.length, 1)
  const turn = turns[0]!
  assert.equal(turn.turn, 1)
  assert.equal(turn.kind, 'turn')
  assert.equal(turn.id, 'turn-1')
  assert.equal(turn.startSeq, 0)
  assert.equal(turn.endSeq, 13)
  assert.equal(turn.startAt, 0)
  assert.equal(turn.endAt, 380)
  assert.equal(turn.durationMs, 380)
  assert.equal(turn.status, 'ok')
  assert.equal(turn.outcome, 'completed')
  assert.equal(turn.steps.length, 2)
  assert.equal(turn.toolCount, 1)
  assert.equal(turn.modelCalls, 2)
  assert.equal(turn.attributes.input, 'do it')

  const [first, second] = turn.steps
  assert.equal(first?.step, 1)
  assert.equal(first?.id, 'turn-1/step-1')
  assert.equal(first?.startSeq, 2)
  assert.equal(first?.endSeq, 7)
  assert.equal(first?.startAt, 20)
  assert.equal(first?.endAt, 165)
  assert.equal(first?.durationMs, 145)
  assert.equal(first?.status, 'ok')

  const model = first?.models[0]!
  assert.equal(model.kind, 'model')
  assert.equal(model.id, 'turn-1/step-1/model-1')
  assert.equal(model.name, 'deepseek/deepseek-chat')
  assert.equal(model.startSeq, 3)
  assert.equal(model.endSeq, 4)
  assert.equal(model.startAt, 30)
  assert.equal(model.endAt, 130)
  assert.equal(model.durationMs, 100)
  assert.equal(model.status, 'ok')
  assert.equal(model.attributes.provider, 'deepseek')
  assert.equal(model.attributes.model, 'deepseek-chat')
  assert.equal(model.attributes.attempt, 1)
  assert.equal(model.attributes.inputTokens, 10)
  assert.equal(model.attributes.outputTokens, 2)
  assert.equal(model.attributes.contentLength, 0)

  const tool = first?.tools[0]!
  assert.equal(tool.kind, 'tool')
  assert.equal(tool.name, 'read')
  assert.equal(tool.callId, 'c1')
  assert.equal(tool.id, 'turn-1/step-1/tool-c1')
  assert.equal(tool.startSeq, 5)
  assert.equal(tool.endSeq, 6)
  assert.equal(tool.startAt, 135)
  assert.equal(tool.endAt, 160)
  assert.equal(tool.durationMs, 25)
  assert.equal(tool.status, 'ok')
  assert.equal(tool.attributes.arguments, '{"path":"a.ts"}')
  assert.equal(tool.attributes.contentLength, 5)

  assert.equal(second?.step, 2)
  assert.equal(second?.id, 'turn-1/step-2')
  assert.equal(second?.startSeq, 8)
  assert.equal(second?.endSeq, 12)
  assert.equal(second?.durationMs, 205)
  assert.equal(second?.tools.length, 0)
  assert.equal(second?.models[0]?.durationMs, 195)
  // 所有 span 都冻结：读取方改不到投影内部。
  assert.equal(Object.isFrozen(turn), true)
  assert.equal(Object.isFrozen(turn.steps), true)
  assert.equal(Object.isFrozen(model), true)
})

test('1b) 重试的下一跳另开一个模型 span，名字与 token 跟着真实路由', () => {
  const events = [
    event(0, 'turn/start', { input: 'retry' }, 0),
    event(1, 'step/start', { index: 1 }, 10),
    event(2, 'request/header', { step: 1, provider: 'primary', model: 'primary-1' }, 20),
    event(3, 'assistant/attempt', {
      step: 1,
      attempt: 1,
      provider: 'primary',
      model: 'primary-1',
      outcome: 'failed',
      error: 'RATE_LIMIT: slow down',
    }, 60),
    event(4, 'assistant/attempt', {
      step: 1,
      attempt: 2,
      provider: 'backup',
      model: 'backup-1',
      outcome: 'completed',
      usage: { inputTokens: 4, outputTokens: 1 },
    }, 110),
    event(5, 'assistant/message', { content: 'ok' }, 115),
    event(6, 'step/end', { index: 1, toolCalls: 0 }, 120),
    event(7, 'turn/end', { steps: 1, outcome: 'completed' }, 125),
  ]
  const step = buildTrace(events)[0]!.steps[0]!
  assert.equal(step.models.length, 2)
  assert.deepEqual(step.models.map((model) => model.name), ['primary/primary-1', 'backup/backup-1'])
  assert.deepEqual(step.models.map((model) => model.status), ['error', 'ok'])
  assert.equal(step.models[0]?.endSeq, 3)
  assert.equal(step.models[1]?.endSeq, 4)
  assert.equal(step.models[1]?.attributes.inputTokens, 4)
  assert.equal(step.models[1]?.attributes.attempt, 2)
})

test('2) 同一 step 两个工具：按 callId 配对，结果乱序到达也不串', () => {
  const events = [
    event(0, 'turn/start', { input: 'two tools' }, 0),
    event(1, 'step/start', { index: 1 }, 10),
    event(2, 'request/header', { step: 1, provider: 'p', model: 'm' }, 20),
    event(3, 'assistant/message', {
      content: '',
      toolCalls: [
        { callId: 'c1', name: 'read', arguments: '{}' },
        { callId: 'c2', name: 'list', arguments: '{}' },
      ],
    }, 100),
    // 后请求的结果先到：按 callId 配对，不按到达顺序。
    event(4, 'tool/result', { callId: 'c2', content: 'two' }, 120),
    event(5, 'tool/result', { callId: 'c1', content: 'one' }, 140),
    event(6, 'step/end', { index: 1, toolCalls: 2 }, 150),
    event(7, 'turn/end', { steps: 1, outcome: 'completed' }, 160),
  ]
  const turn = buildTrace(events)[0]!
  assert.equal(turn.toolCount, 2)
  const tools = turn.steps[0]!.tools
  assert.deepEqual(tools.map((tool) => tool.callId), ['c1', 'c2'])
  assert.deepEqual(tools.map((tool) => tool.startSeq), [3, 3])
  assert.deepEqual(tools.map((tool) => tool.endSeq), [5, 4])
  assert.deepEqual(tools.map((tool) => tool.durationMs), [40, 20])
})

test('3) 失败的模型尝试：attempt 收模型 span，turn/end 把整棵树收成 error', () => {
  const events = [
    event(0, 'turn/start', { input: 'bad' }, 0),
    event(1, 'step/start', { index: 1 }, 10),
    event(2, 'request/header', { step: 1, provider: 'p', model: 'm' }, 20),
    event(3, 'assistant/attempt', {
      step: 1,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'failed',
      error: 'PROVIDER_ERROR: boom',
    }, 120),
    // 失败时 loop 不写 step/end，只写 turn/end 收尾。
    event(4, 'turn/end', { steps: 1, outcome: 'failed' }, 130),
  ]
  const turn = buildTrace(events)[0]!
  assert.equal(turn.status, 'error')
  assert.equal(turn.outcome, 'failed')
  assert.equal(turn.modelCalls, 1)
  assert.equal(turn.endSeq, 4)
  const step = turn.steps[0]!
  assert.equal(step.status, 'error')
  assert.equal(step.endSeq, 4)
  const model = step.models[0]!
  assert.equal(model.status, 'error')
  assert.equal(model.endSeq, 3)
  assert.equal(model.durationMs, 100)
  assert.equal(model.attributes.attempt, 1)
  assert.equal(model.attributes.error, 'PROVIDER_ERROR: boom')
})

test('4) 取消的尝试：span 与树都标 cancelled', () => {
  const events = [
    event(0, 'turn/start', { input: 'stop' }, 0),
    event(1, 'step/start', { index: 1 }, 10),
    event(2, 'request/header', { step: 1, provider: 'p', model: 'm' }, 20),
    event(3, 'assistant/attempt', {
      step: 1,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'cancelled',
      error: 'ABORTED: stop',
    }, 60),
    event(4, 'turn/end', { steps: 1, outcome: 'cancelled' }, 70),
  ]
  const turn = buildTrace(events)[0]!
  assert.equal(turn.status, 'cancelled')
  assert.equal(turn.outcome, 'cancelled')
  assert.equal(turn.steps[0]?.status, 'cancelled')
  assert.equal(turn.steps[0]?.models[0]?.status, 'cancelled')
  assert.equal(turn.steps[0]?.models[0]?.startSeq, 2)
  assert.equal(turn.steps[0]?.models[0]?.endSeq, 3)
})

test('5) 未闭合 turn：收尾到日志末尾，标 running，endSeq 留空', () => {
  const events = [
    event(0, 'turn/start', { input: 'open' }, 0),
    event(1, 'step/start', { index: 1 }, 10),
    event(2, 'request/header', { step: 1, provider: 'p', model: 'm' }, 20),
    event(3, 'assistant/attempt', {
      step: 1,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'completed',
    }, 110),
    event(4, 'assistant/message', { content: 'still going' }, 120),
  ]
  const turns = buildTrace(events)
  assert.equal(turns.length, 1)
  const turn = turns[0]!
  assert.equal(turn.status, 'running')
  assert.equal(turn.endSeq, undefined)
  assert.equal(turn.endAt, 120)
  assert.equal(turn.durationMs, 120)
  assert.equal(turn.outcome, undefined)
  const step = turn.steps[0]!
  assert.equal(step.status, 'running')
  assert.equal(step.endSeq, undefined)
  assert.equal(step.endAt, 120)
  // 模型 span 有明确结束事件（assistant/attempt），状态仍是 ok。
  assert.equal(step.models[0]?.status, 'ok')
  assert.equal(step.models[0]?.endSeq, 3)
  assert.equal(step.models[0]?.endAt, 110)
})

test('6) 没有 turn/start 的旧日志：显式报错，不合成退化时间线', () => {
  assert.throws(
    () => buildTrace([
      event(0, 'user/message', { content: 'one' }, 0),
      event(1, 'assistant/message', { content: 'a1' }, 100),
    ]),
    /requires turn\/start events/,
  )
})

test('7) tool/result 缺 callId：显式报错，不按出现顺序猜配对', () => {
  const events = [
    event(0, 'turn/start', { input: 'x' }, 0),
    event(1, 'step/start', { index: 1 }, 10),
    event(2, 'request/header', { step: 1, provider: 'p', model: 'm' }, 20),
    event(3, 'assistant/message', {
      content: '',
      toolCalls: [{ callId: 'c1', name: 'read', arguments: '{}' }],
    }, 100),
    event(4, 'tool/result', { content: 'no callId here' }, 120),
  ]
  assert.throws(() => buildTrace(events), /tool\/result at seq 4 has no callId/)
})
test('8) 乱序事件数组：seq 完整时先按 seq 排序再配对', () => {
  const shuffled = [
    event(10, 'step/end', { index: 1, toolCalls: 1 }, 165),
    event(6, 'tool/result', { callId: 'c1', content: 'hello' }, 160),
    event(0, 'turn/start', { input: 'do it' }, 0),
    event(5, 'assistant/message', {
      content: '',
      toolCalls: [{ callId: 'c1', name: 'read', arguments: '{}' }],
    }, 135),
    event(4, 'assistant/attempt', {
      step: 1,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'completed',
    }, 130),
    event(11, 'turn/end', { steps: 1, outcome: 'completed' }, 380),
    event(2, 'step/start', { index: 1 }, 20),
    event(3, 'request/header', { step: 1, provider: 'p', model: 'm' }, 30),
  ]
  const turn = buildTrace(shuffled)[0]!
  assert.equal(turn.startSeq, 0)
  assert.equal(turn.endSeq, 11)
  assert.equal(turn.status, 'ok')
  assert.equal(turn.steps[0]?.models[0]?.endSeq, 4)
  assert.equal(turn.steps[0]?.tools[0]?.endSeq, 6)
  assert.equal(turn.steps[0]?.tools[0]?.durationMs, 25)
})

test('9) 事件缺 time：用前后相邻事件推算，时长不为 NaN', () => {
  const events = [
    timeless(0, 'turn/start', { input: 'no clock' }),
    event(1, 'step/start', { index: 1 }, 1000),
    timeless(2, 'request/header', { step: 1, provider: 'p', model: 'm' }),
    timeless(3, 'assistant/attempt', {
      step: 1,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'completed',
    }),
    timeless(4, 'assistant/message', { content: 'done' }),
    event(5, 'turn/end', { steps: 1, outcome: 'completed' }, 2000),
  ]
  const turn = buildTrace(events)[0]!
  // 0 号事件没有时间，用后面第一条已知时间（1000）；2/3/4 号用前一条（1000）。
  assert.equal(turn.startAt, 1000)
  assert.equal(turn.durationMs, 1000)
  assert.equal(turn.steps[0]?.startAt, 1000)
  assert.equal(turn.steps[0]?.models[0]?.startAt, 1000)
  assert.equal(turn.steps[0]?.models[0]?.endAt, 1000)
  assert.equal(turn.steps[0]?.models[0]?.durationMs, 0)
  assert.equal(turn.steps[0]?.models[0]?.endSeq, 3)
  assert.equal(Number.isFinite(turn.durationMs), true)
})

test('10) readTrace 从会话文件读出同一棵树，CLI 文本树按层缩进', async () => {
  const home = await mkdtemp(join(tmpdir(), 'session-trace-'))
  await mkdir(join(home, 'sessions'), { recursive: true })
  const header = {
    format: 'new-harness.session',
    version: SESSION_FORMAT_VERSION,
    recordId: 'trace-demo',
    meta: {},
  }
  const lines = [JSON.stringify(header), ...TWO_STEP_TURN.map((item) => JSON.stringify(item))]
  await writeFile(join(home, 'sessions', 'trace-demo.jsonl'), lines.join('\n') + '\n', 'utf8')

  const turns = await readTrace(home, 'trace-demo')
  assert.deepEqual(turns, buildTrace(TWO_STEP_TURN))

  assert.equal(renderTrace([]), '')
  assert.deepEqual(renderTrace(turns).split('\n'), [
    'turn 1  ok  380ms  steps=2 tools=1 models=2',
    '  step 1  ok  145ms  tools=1',
    '    deepseek/deepseek-chat  ok  100ms  tokens=10/2',
    '    read  ok  25ms  callId=c1',
    '  step 2  ok  205ms  tools=0',
    '    deepseek/deepseek-chat  ok  195ms  tokens=12/3',
  ])
})

test('11) 空日志不造树；树相关事件出现在轮外时报错', () => {
  assert.deepEqual(buildTrace([]), [])
  assert.throws(
    () => buildTrace([event(0, 'assistant/message', { content: 'orphan' }, 0)]),
    /requires turn\/start events/,
  )
  assert.throws(
    () => buildTrace([
      event(0, 'turn/start', { input: 't' }, 0),
      event(1, 'step/start', { index: 1 }, 10),
      event(2, 'turn/end', { steps: 1, outcome: 'completed' }, 20),
      event(3, 'step/start', { index: 2 }, 30),
    ]),
    /step\/start at seq 3 is outside any turn\/start/,
  )
})

test('12) step/start 遗留的 phase/node 字段被忽略，不进入 StepTrace 也不打印', () => {
  const events = [
    event(0, 'turn/start', { input: 'plan and execute' }, 0),
    event(1, 'user/message', { content: 'plan and execute' }, 10),
    event(2, 'step/start', { index: 1, phase: 'think', node: 'plan' }, 20),
    event(3, 'request/header', { step: 1, provider: 'p', model: 'm' }, 30),
    event(4, 'assistant/attempt', {
      step: 1,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'completed',
      usage: { inputTokens: 4, outputTokens: 2 },
    }, 55),
    event(5, 'assistant/message', { content: '1. read it' }, 60),
    event(6, 'step/end', { index: 1, toolCalls: 0 }, 65),
    event(7, 'step/start', { index: 2, phase: 'react', node: 'execute' }, 70),
    event(8, 'request/header', { step: 2, provider: 'p', model: 'm' }, 75),
    event(9, 'assistant/attempt', {
      step: 2,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'completed',
      usage: { inputTokens: 6, outputTokens: 3 },
    }, 115),
    event(10, 'assistant/message', { content: 'done' }, 120),
    event(11, 'step/end', { index: 2, toolCalls: 0 }, 125),
    event(12, 'turn/end', { steps: 2, outcome: 'completed' }, 130),
  ]
  const turn = buildTrace(events)[0]!
  assert.equal('phase' in turn.steps[0]!, false)
  assert.equal('node' in turn.steps[0]!, false)
  assert.equal(turn.steps[0]?.attributes.phase, undefined)
  assert.equal(turn.steps[0]?.attributes.node, undefined)
  assert.deepEqual(renderTrace(buildTrace(events)).split('\n'), [
    'turn 1  ok  130ms  steps=2 tools=0 models=2',
    '  step 1  ok  45ms  tools=0',
    '    p/m  ok  25ms  tokens=4/2',
    '  step 2  ok  55ms  tools=0',
    '    p/m  ok  40ms  tokens=6/3',
  ])
})

test('13) 缺 step/start 或 request/header：显式报错，不补隐式步、不猜模型 span', () => {
  assert.throws(
    () => buildTrace([
      event(0, 'turn/start', { input: 'implicit' }, 0),
      event(1, 'request/header', { step: 1, provider: 'p', model: 'm' }, 10),
      event(2, 'turn/end', { steps: 1, outcome: 'completed' }, 20),
    ]),
    /request\/header at seq 1 has no open step\/start/,
  )
  assert.throws(
    () => buildTrace([
      event(0, 'turn/start', { input: 'no header' }, 0),
      event(1, 'step/start', { index: 1 }, 10),
      event(2, 'assistant/message', { content: 'done' }, 20),
      event(3, 'step/end', { index: 1, toolCalls: 0 }, 25),
      event(4, 'turn/end', { steps: 1, outcome: 'completed' }, 30),
    ]),
    /assistant\/message at seq 2 has no preceding request\/header/,
  )
})