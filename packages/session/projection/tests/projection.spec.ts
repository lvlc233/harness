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
    { turn: 1, startSeq: 0, input: 'one', reply: 'a1' },
    { turn: 2, startSeq: 2, input: 'two', reply: 'a2' },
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