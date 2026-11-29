/**
 * 历史回放的契约：`/api/history` 的轮次带 `events` 时，页面用与实时相同的
 * 归约器重建工具卡、错误与 usage；老轮次没有事件时仍按 input/reply 文本回放。
 *
 * 这里只测 `harness-session` 的纯函数（`pageEventsFromTurn` / `runsFromTurns`），
 * 真实渲染由 apps/client 的 tsc 与页面验收覆盖。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { activityFromItems, pageEventsFromTurn, runsFromTurns } from '@new-harness/client-ui-core/harness-session'
import type { HistoryTurn } from '@new-harness/client-ui-core/harness-session'

/** 一轮带工具调用的正常历史：两 step，第一步读文件，第二步回答。 */
const toolTurn: HistoryTurn = {
  turn: 1,
  input: '读一下 a.ts',
  reply: '看完了',
  outcome: 'completed',
  inputTokens: 30,
  outputTokens: 8,
  events: [
    { seq: 0, time: 1_000, type: 'turn/start', data: { input: '读一下 a.ts' } },
    { seq: 1, time: 1_001, type: 'user/message', data: { content: '读一下 a.ts' } },
    { seq: 2, time: 1_002, type: 'step/start', data: { index: 1 } },
    { seq: 3, time: 1_003, type: 'request/header', data: { step: 1, provider: 'p', model: 'm-1' } },
    {
      seq: 4,
      time: 1_004,
      type: 'assistant/message',
      data: {
        content: '',
        toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }],
        usage: { inputTokens: 20, outputTokens: 5 },
      },
    },
    { seq: 5, time: 1_400, type: 'tool/result', data: { callId: 'c1', content: 'hello' } },
    { seq: 6, time: 1_401, type: 'assistant/message', data: { content: '看完了', usage: { inputTokens: 10, outputTokens: 3 } } },
    { seq: 7, time: 1_402, type: 'step/end', data: { index: 2, toolCalls: 0 } },
    { seq: 8, time: 1_403, type: 'turn/end', data: { steps: 2, outcome: 'completed' } },
  ],
}

test('1) 带 events 的轮次重建工具卡、助手文本与 usage', () => {
  const [run] = runsFromTurns('s1', [toolTurn], { model: '默认模型', now: 10_000 })
  assert.ok(run !== undefined)
  assert.equal(run.status, 'done')
  // 模型取这一轮 request/header 里实际用的那条。
  assert.equal(run.model, 'm-1')
  assert.equal(run.prompt, '读一下 a.ts')
  assert.equal(run.createdAt, 1_000)
  assert.deepEqual(run.usage, { input: 30, output: 8 })
  assert.equal(run.contextUsed, 30)
  assert.equal(run.permission, undefined)

  assert.deepEqual(run.items.map((item) => item.kind), ['user', 'tool', 'assistant'])

  const toolItem = run.items[1]
  assert.ok(toolItem !== undefined && toolItem.kind === 'tool')
  assert.equal(toolItem.id, 'turn-s1-1:tool:c1')
  assert.equal(toolItem.tool.label, 'read')
  assert.equal(toolItem.tool.kind, 'read')
  assert.equal(toolItem.tool.status, 'done')
  // 调用参数来自 assistant/message 的 toolCalls，结果来自配对的 tool/result。
  assert.equal(toolItem.tool.input, '{"path":"a.ts"}')
  assert.equal(toolItem.tool.output, 'hello')
  assert.equal(toolItem.tool.startedAt, 1_004)
  assert.equal(toolItem.tool.endedAt, 1_400)

  const reply = run.items[2]
  assert.ok(reply !== undefined && reply.kind === 'assistant')
  assert.equal(reply.text, '看完了')
  assert.equal(reply.streaming, false)

  // 活动列表与实时同源：不写进 RunView.activities，由 items 现算（避免重复）。
  assert.deepEqual(run.activities, [])
  assert.deepEqual(
    activityFromItems('s1', run.items).map((event) => event.kind),
    ['run', 'tool'],
  )
})

test('2) 工具结果失败与模型尝试失败都重建成错误', () => {
  const turn: HistoryTurn = {
    turn: 1,
    input: '跑一下',
    outcome: 'failed',
    events: [
      { seq: 0, time: 5_000, type: 'turn/start', data: { input: '跑一下' } },
      { seq: 1, time: 5_001, type: 'step/start', data: { index: 1 } },
      {
        seq: 2,
        time: 5_002,
        type: 'assistant/message',
        data: { content: '', toolCalls: [{ callId: 'c1', name: 'terminal', arguments: '{"command":"false"}' }] },
      },
      { seq: 3, time: 5_100, type: 'tool/result', data: { callId: 'c1', content: 'exit 1', isError: true } },
      { seq: 4, time: 5_101, type: 'assistant/attempt', data: { step: 1, outcome: 'failed', error: 'LLM_PROVIDER_FAILED: boom' } },
      { seq: 5, time: 5_102, type: 'turn/end', data: { steps: 1, outcome: 'failed' } },
    ],
  }
  const [run] = runsFromTurns('s2', [turn])
  assert.ok(run !== undefined)
  assert.equal(run.status, 'failed')

  const toolItem = run.items.find((item) => item.kind === 'tool')
  assert.ok(toolItem !== undefined && toolItem.kind === 'tool')
  assert.equal(toolItem.tool.status, 'error')
  assert.equal(toolItem.tool.meta, '失败')
  assert.equal(toolItem.tool.output, 'exit 1')

  const notice = run.items.find((item) => item.kind === 'notice')
  assert.ok(notice !== undefined && notice.kind === 'notice')
  assert.equal(notice.text, 'LLM_PROVIDER_FAILED: boom')
  assert.equal(notice.tone, 'error')
})

test('3) 取消的轮次是 stopped，取消的尝试不出错误通知', () => {
  const turn: HistoryTurn = {
    turn: 1,
    input: '取消我',
    outcome: 'cancelled',
    events: [
      { seq: 0, time: 6_000, type: 'turn/start', data: { input: '取消我' } },
      { seq: 1, time: 6_001, type: 'step/start', data: { index: 1 } },
      { seq: 2, time: 6_002, type: 'assistant/attempt', data: { step: 1, outcome: 'cancelled', error: 'aborted' } },
      { seq: 3, time: 6_003, type: 'turn/end', data: { steps: 1, outcome: 'cancelled' } },
    ],
  }
  const [run] = runsFromTurns('s3', [turn])
  assert.ok(run !== undefined)
  assert.equal(run.status, 'stopped')
  assert.deepEqual(run.items.map((item) => item.kind), ['user'])
})

test('4) 老会话没有 events：仍按 input/reply 文本回放', () => {
  const legacy: HistoryTurn = { turn: 1, input: '旧问题', reply: '旧回答', outcome: 'completed' }
  assert.deepEqual(pageEventsFromTurn(legacy), [])
  const [run] = runsFromTurns('s4', [legacy], { model: '默认模型', now: 10_000 })
  assert.ok(run !== undefined)
  assert.equal(run.status, 'done')
  assert.equal(run.model, '默认模型')
  assert.deepEqual(run.items.map((item) => item.kind), ['user', 'assistant'])
  const reply = run.items[1]
  assert.ok(reply !== undefined && reply.kind === 'assistant')
  assert.equal(reply.text, '旧回答')
  assert.equal(run.usage, undefined)
})
