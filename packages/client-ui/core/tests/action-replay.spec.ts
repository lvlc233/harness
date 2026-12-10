/**
 * action 在页面侧的契约：record 事件还原成执行记录行、失败还原成可见失败、
 * 实时事件与历史回放走同一个归约器、形状不对直接报错。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LiveRunReducer,
  actionEventOf,
  actionFailedEventOf,
  pageEventsFromTurn,
  runsFromTurns,
} from '@new-harness/client-ui-core/harness-session'
import type { HistoryTurn } from '@new-harness/client-ui-core/harness-session'

/** 一条合法的 action/result 负载。 */
const result = {
  action: 'harness.notes.search',
  title: '搜索笔记',
  args: { query: '设计稿' },
  receipt: '找到 1 条笔记',
  result: { notes: [{ id: 'note-1', text: '设计稿明天要交' }] },
}

/**
 * 一轮带动作事件的历史。
 * @param type - record 事件类型。
 * @param data - 事件负载。
 * @returns 历史轮次。
 */
function actionTurn(type: string, data: unknown): HistoryTurn {
  return {
    turn: 1,
    input: '找一下笔记里关于设计稿的内容',
    outcome: 'completed',
    events: [
      { seq: 0, time: 1_000, type: 'turn/start', data: { input: '找一下笔记里关于设计稿的内容' } },
      { seq: 1, time: 1_001, type: 'user/message', data: { content: '找一下笔记里关于设计稿的内容' } },
      { seq: 2, time: 1_002, type: 'step/start', data: { index: 1 } },
      { seq: 3, time: 1_003, type: 'assistant/message', data: { content: '我去找一下。' } },
      { seq: 4, time: 1_004, type, data },
      { seq: 5, time: 1_005, type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
    ] as HistoryTurn['events'],
  }
}

test('1) 历史里的 action/result 还原成执行记录行', () => {
  const runs = runsFromTurns('s1', [actionTurn('action/result', result)])
  const item = runs[0]?.items.find((entry) => entry.kind === 'action')
  assert.ok(item !== undefined && item.kind === 'action')
  assert.equal(item.action.action, 'harness.notes.search')
  assert.equal(item.action.title, '搜索笔记')
  assert.deepEqual(item.action.args, { query: '设计稿' })
  assert.equal(item.action.status, 'done')
  assert.equal(item.action.receipt, '找到 1 条笔记')
  assert.deepEqual(item.action.result, { notes: [{ id: 'note-1', text: '设计稿明天要交' }] })
})

test('2) action/failed 还原成可见的失败行，不是静默丢失', () => {
  const pages = pageEventsFromTurn(actionTurn('action/failed', {
    action: 'harness.notes.remove',
    title: '删一条笔记',
    args: { id: 'note-1' },
    error: '这个动作需要你在扩展里确认',
  }))
  const page = pages.find((entry) => entry.type === 'action-failed')
  assert.deepEqual(page, {
    type: 'action-failed',
    action: 'harness.notes.remove',
    title: '删一条笔记',
    args: { id: 'note-1' },
    error: '这个动作需要你在扩展里确认',
    at: 1_004,
  })
})

test('3) 写入方形状不对时直接报错，不画一条假记录', () => {
  assert.throws(() => actionEventOf({ ...result, action: '' }), /non-empty action/)
  assert.throws(() => actionEventOf({ ...result, title: '' }), /non-empty title/)
  assert.throws(() => actionEventOf({ ...result, args: null }), /args object/)
  assert.throws(() => actionFailedEventOf({ error: '' }), /non-empty error/)
})

test('4) 实时 SSE 的 action 与历史回放归约成同一种 item', () => {
  const reducer = new LiveRunReducer({ scope: 'run-1', prompt: '找一下', time: 1_000 })
  reducer.apply([
    { type: 'text-delta', text: '我去找一下。' },
    actionEventOf(result),
    { type: 'done' },
  ])
  const item = reducer.run.items.find((entry) => entry.kind === 'action')
  assert.ok(item !== undefined && item.kind === 'action')
  assert.equal(item.action.status, 'done')
  assert.equal(item.action.receipt, '找到 1 条笔记')
  assert.equal(reducer.run.status, 'done')
})

test('5) 实时 SSE 的 action-failed 也进同一种 item，状态是 failed', () => {
  const reducer = new LiveRunReducer({ scope: 'run-2', prompt: '删掉', time: 1_000 })
  reducer.apply([
    actionFailedEventOf({ action: 'harness.notes.remove', title: '删一条笔记', error: '需要确认' }),
  ])
  const item = reducer.run.items.find((entry) => entry.kind === 'action')
  assert.ok(item !== undefined && item.kind === 'action')
  assert.equal(item.action.status, 'failed')
  assert.equal(item.action.error, '需要确认')
})
