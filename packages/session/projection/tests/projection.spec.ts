/**
 * 会话投影的契约测试：完整轮、失败轮与老会话回退。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { RecordEvent } from '@new-harness/record'
import { projectTurns } from '../src/index.ts'

/**
 * 造一个事件。
 * @param seq - 序号。
 * @param type - 类型。
 * @param data - 负载。
 * @returns 事件。
 */
function event(seq: number, type: string, data: unknown): RecordEvent {
  return { seq, time: seq, type, data } as unknown as RecordEvent
}

test('1) 完整两 step 轮次', () => {
  const events = [
    event(0, 'turn/start', { input: 'do it' }),
    event(1, 'user/message', { content: 'do it' }),
    event(2, 'step/start', { index: 1 }),
    event(3, 'assistant/message', { content: 'calling' }),
    event(4, 'step/end', { index: 1, toolCalls: 1 }),
    event(5, 'step/start', { index: 2 }),
    event(6, 'assistant/message', { content: 'done' }),
    event(7, 'step/end', { index: 2, toolCalls: 0 }),
    event(8, 'turn/end', { steps: 2, outcome: 'completed' }),
  ]
  const turns = projectTurns(events)
  assert.equal(turns.length, 1)
  assert.deepEqual(turns[0], {
    turn: 1,
    startSeq: 0,
    endSeq: 8,
    input: 'do it',
    steps: 2,
    outcome: 'completed',
    toolCalls: 1,
    attempts: 0,
    reply: 'done',
    events,
  })
})

test('2) 失败轮与未闭合轮', () => {
  const events = [
    event(0, 'turn/start', { input: 'bad' }),
    event(1, 'user/message', { content: 'bad' }),
    event(2, 'step/start', { index: 1 }),
    event(3, 'turn/end', { steps: 1, outcome: 'failed' }),
    event(4, 'turn/start', { input: 'open' }),
    event(5, 'user/message', { content: 'open' }),
  ]
  const turns = projectTurns(events)
  assert.equal(turns.length, 2)
  assert.equal(turns[0]?.outcome, 'failed')
  assert.equal(turns[1]?.outcome, undefined)
  assert.equal(turns[1]?.steps, 0)
})

test('3) 老会话按 user 消息分轮', () => {
  const events = [
    event(0, 'user/message', { content: 'one' }),
    event(1, 'assistant/message', { content: 'a1' }),
    event(2, 'user/message', { content: 'two' }),
    event(3, 'assistant/message', { content: 'a2' }),
  ]
  const turns = projectTurns(events)
  assert.deepEqual(turns, [
    { turn: 1, startSeq: 0, input: 'one', reply: 'a1', events: events.slice(0, 2) },
    { turn: 2, startSeq: 2, input: 'two', reply: 'a2', events: events.slice(2, 4) },
  ])
})

test('4) 失败的模型尝试计入 attempts', () => {
  const events = [
    event(0, 'turn/start', { input: 'x' }),
    event(1, 'step/start', { index: 1 }),
    event(2, 'request/header', { step: 1, provider: 'p', model: 'm' }),
    event(3, 'assistant/attempt', { step: 1, outcome: 'failed', error: 'boom' }),
    event(4, 'turn/end', { steps: 1, outcome: 'failed' }),
  ]
  const turns = projectTurns(events)
  assert.equal(turns[0]?.attempts, 1)
  assert.equal(turns[0]?.outcome, 'failed')
})
test('5) 汇总一轮内多个 assistant 消息的 usage', () => {
  const events = [
    event(0, 'turn/start', { input: 'x' }),
    event(1, 'step/start', { index: 1 }),
    event(2, 'assistant/message', { content: 'a', usage: { inputTokens: 10, outputTokens: 2 } }),
    event(3, 'step/end', { index: 1, toolCalls: 1 }),
    event(4, 'step/start', { index: 2 }),
    event(5, 'assistant/message', { content: 'b', usage: { inputTokens: 5, outputTokens: 1 } }),
    event(6, 'step/end', { index: 2, toolCalls: 0 }),
    event(7, 'turn/end', { steps: 2, outcome: 'completed' }),
  ]
  const turns = projectTurns(events)
  assert.equal(turns[0]?.inputTokens, 15)
  assert.equal(turns[0]?.outputTokens, 3)
})

test('6) 每轮事件切片按 turn 边界，含工具调用与结果', () => {
  const events = [
    event(0, 'turn/start', { input: '读文件' }),
    event(1, 'user/message', { content: '读文件' }),
    event(2, 'step/start', { index: 1 }),
    event(3, 'assistant/message', {
      content: '',
      toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }],
      usage: { inputTokens: 11, outputTokens: 3 },
    }),
    event(4, 'tool/result', { callId: 'c1', content: 'hello' }),
    event(5, 'step/end', { index: 1, toolCalls: 1 }),
    event(6, 'step/start', { index: 2 }),
    event(7, 'assistant/message', { content: '看完了' }),
    event(8, 'step/end', { index: 2, toolCalls: 0 }),
    event(9, 'turn/end', { steps: 2, outcome: 'completed' }),
    event(10, 'turn/start', { input: '下一轮' }),
    event(11, 'user/message', { content: '下一轮' }),
    event(12, 'assistant/attempt', { step: 1, outcome: 'failed', error: 'boom' }),
    event(13, 'turn/end', { steps: 1, outcome: 'failed' }),
  ]
  const turns = projectTurns(events)
  assert.equal(turns.length, 2)
  assert.deepEqual(turns[0]?.events.map((item) => item.seq), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual(turns[1]?.events.map((item) => item.seq), [10, 11, 12, 13])
  // 工具调用与结果都在切片里：客户端靠它重放工具卡，而不是只看摘要。
  const slice = turns[0]?.events ?? []
  const call = slice.find((item) => item.type === 'assistant/message')
  assert.deepEqual((call?.data as { toolCalls?: unknown[] }).toolCalls, [
    { callId: 'c1', name: 'read', arguments: '{"path":"a.ts"}' },
  ])
  assert.equal(slice.some((item) => item.type === 'tool/result'), true)
  // 失败尝试与它的错误在下一轮的切片里。
  assert.deepEqual(
    (turns[1]?.events ?? []).find((item) => item.type === 'assistant/attempt')?.data,
    { step: 1, outcome: 'failed', error: 'boom' },
  )
  assert.equal(Object.isFrozen(slice), true)
})

test('7) 老会话的事件切片按 user 消息分轮', () => {
  const events = [
    event(0, 'assistant/message', { content: '早期没有归属的回复' }),
    event(1, 'user/message', { content: 'one' }),
    event(2, 'assistant/message', {
      content: 'a1',
      toolCalls: [{ callId: 'c1', name: 'list', arguments: '{}' }],
    }),
    event(3, 'tool/result', { callId: 'c1', content: '[]' }),
    event(4, 'user/message', { content: 'two' }),
    event(5, 'assistant/message', { content: 'a2' }),
  ]
  const turns = projectTurns(events)
  assert.equal(turns.length, 2)
  assert.deepEqual(turns[0]?.events.map((item) => item.seq), [1, 2, 3])
  assert.deepEqual(turns[1]?.events.map((item) => item.seq), [4, 5])
  assert.equal(turns[0]?.reply, 'a1')
  assert.equal(turns[1]?.reply, 'a2')
})

test('8) request/snapshot 只服务审计：record 里有，UI 事件切片里没有', () => {
  const snapshot = { step: 1, hash: 'h1', snapshot: { system: 's' } }
  const lifecycle = [
    event(0, 'turn/start', { input: 'x' }),
    event(1, 'user/message', { content: 'x' }),
    event(2, 'step/start', { index: 1 }),
    event(3, 'request/header', { step: 1, provider: 'p', model: 'm' }),
    event(4, 'request/snapshot', snapshot),
    event(5, 'assistant/message', { content: 'done' }),
    event(6, 'step/end', { index: 1, toolCalls: 0 }),
    event(7, 'turn/end', { steps: 1, outcome: 'completed' }),
  ]
  const turns = projectTurns(lifecycle)
  assert.equal(turns.length, 1)
  // record 事件仍在输入里；UI 切片保留 header 与消息，跳过快照。
  assert.equal(lifecycle.some((item) => item.type === 'request/snapshot'), true)
  assert.deepEqual(turns[0]?.events.map((item) => item.seq), [0, 1, 2, 3, 5, 6, 7])
  assert.equal(turns[0]?.events.some((item) => item.type === 'request/snapshot'), false)

  // 老会话的切片走另一条路径，同样跳过快照。
  const legacy = [
    event(0, 'user/message', { content: 'one' }),
    event(1, 'request/snapshot', snapshot),
    event(2, 'assistant/message', { content: 'a1' }),
  ]
  assert.deepEqual(
    projectTurns(legacy)[0]?.events.map((item) => item.seq),
    [0, 2],
  )
})