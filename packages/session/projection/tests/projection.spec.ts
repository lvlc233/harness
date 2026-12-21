/**
 * 会话投影的契约测试：完整轮、失败轮与缺生命周期事件的拒绝。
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

test('3) 没有 turn/start 的旧日志：显式报错，不按 user 消息分轮', () => {
  assert.throws(
    () => projectTurns([
      event(0, 'user/message', { content: 'one' }),
      event(1, 'assistant/message', { content: 'a1' }),
    ]),
    /requires turn\/start events/,
  )
})

test('4) 每次真实尝试都计入 attempts（成功也算）', () => {
  const events = [
    event(0, 'turn/start', { input: 'x' }),
    event(1, 'step/start', { index: 1 }),
    event(2, 'request/header', { step: 1, provider: 'p', model: 'm' }),
    event(3, 'assistant/attempt', {
      step: 1,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'failed',
      error: 'PROVIDER_ERROR: boom',
    }),
    event(4, 'assistant/attempt', {
      step: 1,
      attempt: 2,
      provider: 'p',
      model: 'm',
      outcome: 'completed',
    }),
    event(5, 'assistant/message', { content: 'ok' }),
    event(6, 'turn/end', { steps: 1, outcome: 'completed' }),
  ]
  const turns = projectTurns(events)
  assert.equal(turns[0]?.attempts, 2)
  assert.equal(turns[0]?.outcome, 'completed')
  assert.equal(turns[0]?.reply, 'ok')
})
test('5) 汇总一轮内各 attempt 的 usage', () => {
  const events = [
    event(0, 'turn/start', { input: 'x' }),
    event(1, 'step/start', { index: 1 }),
    event(2, 'assistant/attempt', {
      step: 1,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'completed',
      usage: { inputTokens: 10, outputTokens: 2 },
    }),
    event(3, 'assistant/message', { content: 'a' }),
    event(4, 'step/end', { index: 1, toolCalls: 1 }),
    event(5, 'step/start', { index: 2 }),
    event(6, 'assistant/attempt', {
      step: 2,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'failed',
      error: 'PROVIDER_ERROR: boom',
      usage: { inputTokens: 5, outputTokens: 1 },
    }),
    event(7, 'assistant/attempt', {
      step: 2,
      attempt: 2,
      provider: 'p',
      model: 'm',
      outcome: 'completed',
      usage: { inputTokens: 2, outputTokens: 1 },
    }),
    event(8, 'assistant/message', { content: 'b' }),
    event(9, 'step/end', { index: 2, toolCalls: 0 }),
    event(10, 'turn/end', { steps: 2, outcome: 'completed' }),
  ]
  const turns = projectTurns(events)
  assert.equal(turns[0]?.inputTokens, 17)
  assert.equal(turns[0]?.outputTokens, 4)
})

test('6) 每轮事件切片按 turn 边界，含工具调用与结果', () => {
  const events = [
    event(0, 'turn/start', { input: '读文件' }),
    event(1, 'user/message', { content: '读文件' }),
    event(2, 'step/start', { index: 1 }),
    event(3, 'assistant/attempt', {
      step: 1,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'completed',
      usage: { inputTokens: 11, outputTokens: 3 },
    }),
    event(4, 'assistant/message', {
      content: '',
      toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }],
    }),
    event(5, 'tool/result', { callId: 'c1', content: 'hello' }),
    event(6, 'step/end', { index: 1, toolCalls: 1 }),
    event(7, 'step/start', { index: 2 }),
    event(8, 'assistant/attempt', {
      step: 2,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'completed',
    }),
    event(9, 'assistant/message', { content: '看完了' }),
    event(10, 'step/end', { index: 2, toolCalls: 0 }),
    event(11, 'turn/end', { steps: 2, outcome: 'completed' }),
    event(12, 'turn/start', { input: '下一轮' }),
    event(13, 'user/message', { content: '下一轮' }),
    event(14, 'assistant/attempt', {
      step: 1,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'failed',
      error: 'PROVIDER_ERROR: boom',
    }),
    event(15, 'turn/end', { steps: 1, outcome: 'failed' }),
  ]
  const turns = projectTurns(events)
  assert.equal(turns.length, 2)
  assert.deepEqual(turns[0]?.events.map((item) => item.seq), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
  assert.deepEqual(turns[1]?.events.map((item) => item.seq), [12, 13, 14, 15])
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
    {
      step: 1,
      attempt: 1,
      provider: 'p',
      model: 'm',
      outcome: 'failed',
      error: 'PROVIDER_ERROR: boom',
    },
  )
  assert.equal(Object.isFrozen(slice), true)
})

test('7) 旧日志没有生命周期事件：报错而不是按 user 消息切轮', () => {
  assert.throws(
    () => projectTurns([
      event(0, 'assistant/message', { content: '早期没有归属的回复' }),
      event(1, 'user/message', { content: 'one' }),
    ]),
    /requires turn\/start events/,
  )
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

  // 没有生命周期事件的旧日志直接报错，不再走另一条切片路径。
  assert.throws(
    () => projectTurns([
      event(0, 'user/message', { content: 'one' }),
      event(1, 'request/snapshot', snapshot),
      event(2, 'assistant/message', { content: 'a1' }),
    ]),
    /requires turn\/start events/,
  )
})