/**
 * 选区契约：正向 open 集扫描、保留量取最大 j、尾部规则、吸收与激进回退。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { CallId } from '@new-harness/record'
import { checkpointContent, keeperStartIndex, safeBoundaries, selectBoundary } from '../src/index.ts'
import type { MessageEntry } from '../src/index.ts'

const cid = (raw: string): CallId => raw as unknown as CallId

/** 一条 user 消息。 */
function user(seq: number, content = `user-${seq}`): MessageEntry {
  return { seq, message: { role: 'user', content } }
}

/** 一条 assistant 文本消息。 */
function assistant(seq: number, content = `assistant-${seq}`): MessageEntry {
  return { seq, message: { role: 'assistant', content } }
}

/** 一条带工具调用的 assistant 消息。 */
function assistantWithCall(seq: number, callId: string): MessageEntry {
  return {
    seq,
    message: {
      role: 'assistant',
      content: '',
      toolCalls: [{ callId: cid(callId), name: 'read', arguments: '{}' }],
    },
  }
}

/** 一条 tool 结果消息。 */
function tool(seq: number, callId: string, content = `tool-${seq}`): MessageEntry {
  return { seq, message: { role: 'tool', callId: cid(callId), content } }
}

/** 一条检查点消息。 */
function checkpoint(seq: number): MessageEntry {
  return { seq, message: { role: 'user', content: checkpointContent('summary') } }
}

test('C12 正向 open 集：调用在跨度内、结果在尾部时 endSeq 不落在 assistant(toolCalls) 上', () => {
  const entries = [
    user(0),
    assistantWithCall(1, 'c1'),
    user(2),
    tool(3, 'c1'),
    assistant(4),
    user(5),
    assistant(6),
  ]
  const safe = safeBoundaries(entries)
  assert.equal(safe.includes(1), false)
  assert.equal(safe.includes(2), false)
  assert.equal(safe.includes(3), true)

  const plan = selectBoundary({
    entries,
    prices: entries.map(() => 10),
    retain: 35,
  })
  // 结果在 index 3，候选 index 2 落在调用未闭合的区间里，只能退到 0。
  assert.equal(plan?.endIndex, 0)
  assert.equal(plan?.endSeq, 0)
  assert.notEqual(plan?.endSeq, 1)
})

test('C12 安全边界不会以孤立 tool 消息开头（end+1 不是 tool）', () => {
  const entries = [user(0), assistantWithCall(1, 'c1'), tool(2, 'c1'), assistant(3)]
  const safe = safeBoundaries(entries)
  assert.deepEqual([...safe], [0, 2, 3])
  const plan = selectBoundary({ entries, prices: [10, 10, 10, 10], retain: 0 })
  assert.equal(plan?.endSeq, 2)
})

test('C37 keeperStart 取最大的 j：尾部价刚够 retain，再前移一个就低于 retain', () => {
  assert.equal(keeperStartIndex([100, 100, 100], 150), 1)
  assert.equal(keeperStartIndex([100, 100, 100], 100), 2)
  assert.equal(keeperStartIndex([100, 100, 100], 301), undefined)
})

test('C37 历史总量小于 retain 时不可压', () => {
  const entries = [user(0), assistant(1)]
  assert.equal(selectBoundary({ entries, prices: [10, 10], retain: 100 }), undefined)
})

test('C11 只有一条消息、或末条是检查点时不可压', () => {
  assert.equal(selectBoundary({ entries: [user(0)], prices: [10], retain: 0 }), undefined)
  const entries = [user(0), checkpoint(1)]
  assert.equal(selectBoundary({ entries, prices: [10, 10], retain: 0 }), undefined)
})

test('选区诚实：跨度覆盖 [0..endSeq]，span 与 endIndex 对齐', () => {
  const entries = [user(0), assistant(1), user(2), assistant(3)]
  const plan = selectBoundary({ entries, prices: [10, 10, 10, 10], retain: 0 })
  assert.equal(plan?.endIndex, 2)
  assert.equal(plan?.endSeq, 2)
  assert.deepEqual(plan?.span.map((entry) => entry.seq), [0, 1, 2])
})

test('吸收规则：endSeq 必须覆盖上一条检查点事件，且必须有新可见消息', () => {
  const entries = [checkpoint(0), user(6), assistant(7)]
  const plan = selectBoundary({
    entries,
    prices: [10, 10, 10],
    retain: 0,
    previousCheckpoint: { eventSeq: 5, endSeq: 5 },
  })
  assert.equal(plan?.endSeq, 6)

  // 终点落在旧检查点事件之前 → 不可压。
  const covered = selectBoundary({
    entries: [checkpoint(0), user(1)],
    prices: [10, 10],
    retain: 0,
    previousCheckpoint: { eventSeq: 5, endSeq: 5 },
  })
  assert.equal(covered, undefined)
})

test('激进回退只在 overflow/无容量时使用：保留预算内无安全边界', () => {
  const entries = [user(0), assistantWithCall(1, 'c1'), user(2), tool(3, 'c1')]
  const prices = [100, 100, 100, 100]
  assert.equal(selectBoundary({ entries, prices, retain: 400 }), undefined)
  const plan = selectBoundary({ entries, prices, retain: 400, aggressive: true })
  assert.equal(plan?.endSeq, 0)
})
