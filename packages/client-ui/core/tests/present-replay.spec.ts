/**
 * present 在页面侧的契约：记录事件还原成留痕行与块、失败还原成可见的错误行、
 * 实时事件与历史回放走同一个归约器。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LiveRunReducer,
  pageEventsFromTurn,
  runsFromTurns,
} from '@new-harness/client-ui-core/harness-session'
import type { HistoryTurn } from '@new-harness/client-ui-core/harness-session'
import { presentEventOf } from '@new-harness/client-ui-core/harness-session'

/** 一条合法的 present 负载。 */
const payload = {
  by: 'user',
  reason: '你要看用量',
  form: 'focused',
  blocks: [{ state: 'usage', params: {}, lifetime: 'session', hadContent: true }],
}

/** 一轮带 present 的历史。 */
const presentTurn = (data: unknown): HistoryTurn => ({
  turn: 1,
  input: '看下用量',
  reply: '用量在上面。',
  outcome: 'completed',
  events: [
    { seq: 0, time: 1_000, type: 'turn/start', data: { input: '看下用量' } },
    { seq: 1, time: 1_001, type: 'user/message', data: { content: '看下用量' } },
    { seq: 2, time: 1_002, type: 'step/start', data: { index: 1 } },
    { seq: 3, time: 1_003, type: 'assistant/message', data: { content: '用量在上面。' } },
    { seq: 4, time: 1_004, type: 'present/action', data },
    { seq: 5, time: 1_005, type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
  ] as HistoryTurn['events'],
})

test('1) 历史里的 present/action 还原成留痕行与块', () => {
  const runs = runsFromTurns('s1', [presentTurn(payload)])
  const item = runs[0]?.items.find((entry) => entry.kind === 'present')
  assert.ok(item !== undefined && item.kind === 'present')
  assert.equal(item.present.by, 'user')
  assert.equal(item.present.form, 'focused')
  assert.equal(item.present.reason, '你要看用量')
  assert.deepEqual(item.present.blocks, [{ state: 'usage', params: {}, lifetime: 'session', hadContent: true }])
})

test('2) present/failed 还原成可见的错误行，不是静默丢失', () => {
  const pages = pageEventsFromTurn({
    ...presentTurn(payload),
    events: [
      { seq: 0, time: 1_000, type: 'turn/start', data: { input: '看下用量' } },
      { seq: 1, time: 1_001, type: 'present/failed', data: { error: '没有「frobnicate」这个状态' } },
      { seq: 2, time: 1_002, type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
    ] as HistoryTurn['events'],
  })
  assert.deepEqual(pages, [{ type: 'error', message: 'present 失败：没有「frobnicate」这个状态', at: 1_001 }])
})

test('3) 写入方形状不对时直接报错，不画一块假的东西', () => {
  assert.throws(() => presentEventOf({ ...payload, by: 'human' }), /by must be/)
  assert.throws(() => presentEventOf({ ...payload, blocks: [] }), /non-empty array/)
  assert.throws(
    () => presentEventOf({ ...payload, blocks: [{ state: 'usage', params: {}, lifetime: 'forever' }] }),
    /unknown lifetime/,
  )
})

test('4) 实时 SSE 的 present 与历史回放归约成同一种 item', () => {
  const reducer = new LiveRunReducer({ scope: 'run-1', prompt: '看下用量', time: 1_000 })
  reducer.apply([
    { type: 'text-delta', text: '用量在上面。' },
    presentEventOf(payload),
    { type: 'done' },
  ])
  const item = reducer.run.items.find((entry) => entry.kind === 'present')
  assert.ok(item !== undefined && item.kind === 'present')
  assert.equal(item.present.form, 'focused')
  assert.equal(reducer.run.status, 'done')
})
