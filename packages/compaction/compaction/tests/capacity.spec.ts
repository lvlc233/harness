/**
 * 容量契约：A1 的绑定规则、保留量收口、溢出例外与两种 overhead 的分工。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ToolSchema } from '@new-harness/llm'
import type { RecordEvent } from '@new-harness/record'
import {
  CompactionError,
  latestStableSnapshot,
  normalizeCompactionConfig,
  resolveCapacity,
  stableOverheadOf,
} from '../src/index.ts'
import type { ResolvedCompactionPolicy } from '../src/index.ts'

const ROUTE = { provider: 'p', model: 'm' }

/** 用给定配置解析一份生效策略。 */
function policyOf(config: Parameters<typeof normalizeCompactionConfig>[0]): ResolvedCompactionPolicy {
  return normalizeCompactionConfig(config)
}

test('C36 只有窗口：阈值按比例与输出预留取小，retainBase = W − O', () => {
  const capacity = resolveCapacity({
    policy: policyOf({ contextWindow: 100_000, thresholdRatio: 0.8, headroomTokens: 8_192 }),
    route: ROUTE,
    model: { maxOutputTokens: 4_096 },
    stableOverhead: 0,
  })
  assert.equal(capacity?.threshold, 80_000)
  assert.equal(capacity?.retainBase, 95_904)
  assert.equal(capacity?.retain, Math.floor(95_904 * 0.16))
  assert.equal(capacity?.binding, 'window')
})

test('C36 只有策略预算：阈值与 retainBase 都是 B', () => {
  const capacity = resolveCapacity({
    policy: policyOf({ historyBudgetTokens: 32_000 }),
    route: ROUTE,
    stableOverhead: 0,
  })
  assert.equal(capacity?.threshold, 32_000)
  assert.equal(capacity?.retainBase, 32_000)
  assert.equal(capacity?.retain, 5_120)
  assert.equal(capacity?.binding, 'budget')
})

test('C36 B 先触发：阈值 = B 且 retainBase = B（不放大到 W−O）', () => {
  const capacity = resolveCapacity({
    policy: policyOf({ contextWindow: 100_000, historyBudgetTokens: 40_000 }),
    route: ROUTE,
    model: { maxOutputTokens: 4_096 },
    stableOverhead: 0,
  })
  assert.equal(capacity?.threshold, 40_000)
  assert.equal(capacity?.retainBase, 40_000)
  assert.equal(capacity?.retain, 6_400)
  assert.equal(capacity?.binding, 'budget')
})

test('C36 窗口先触发：阈值 = windowThreshold 且 retainBase = W − O', () => {
  const capacity = resolveCapacity({
    policy: policyOf({ contextWindow: 100_000, historyBudgetTokens: 200_000 }),
    route: ROUTE,
    model: { maxOutputTokens: 4_096 },
    stableOverhead: 0,
  })
  assert.equal(capacity?.threshold, 80_000)
  assert.equal(capacity?.retainBase, 95_904)
  assert.equal(capacity?.retain, Math.floor(95_904 * 0.16))
  assert.equal(capacity?.binding, 'window')
})

test('retainTokens 覆盖比例；retain 被 stableOverhead 收口到 阈值 − overhead − 1', () => {
  const fixed = resolveCapacity({
    policy: policyOf({ historyBudgetTokens: 32_000, retainTokens: 5_000 }),
    route: ROUTE,
    stableOverhead: 0,
  })
  assert.equal(fixed?.retain, 5_000)
  const clamped = resolveCapacity({
    policy: policyOf({ historyBudgetTokens: 32_000, retainTokens: 5_000 }),
    route: ROUTE,
    stableOverhead: 31_500,
  })
  assert.equal(clamped?.retain, 499)
})

test('C21 两种 overhead 分工：stableOverhead 判配置合法性，溢出模式保留量 0 不受约束', () => {
  const policy = policyOf({ historyBudgetTokens: 32_000 })
  assert.throws(
    () => resolveCapacity({ policy, route: ROUTE, stableOverhead: 32_000 }),
    (error: unknown) => {
      assert.ok(error instanceof CompactionError)
      assert.equal(error.code, 'CAPACITY_TOO_SMALL')
      assert.match(error.message, /p\/m/)
      return true
    },
  )
  const overflow = resolveCapacity({ policy, route: ROUTE, stableOverhead: 40_000, overflow: true })
  assert.equal(overflow?.retain, 0)
  assert.equal(overflow?.threshold, 32_000)
})

test('C21 W − O − H ≤ 0 是配置错误', () => {
  assert.throws(
    () => resolveCapacity({
      policy: policyOf({ contextWindow: 20_000 }),
      route: ROUTE,
      maxOutputTokens: 16_000,
      stableOverhead: 0,
    }),
    (error: unknown) => {
      assert.ok(error instanceof CompactionError)
      assert.equal(error.code, 'CAPACITY_TOO_SMALL')
      assert.match(error.message, /window 20000/)
      return true
    },
  )
})

test('C38 两个容量来源都没有时返回 undefined（不做主动压缩）', () => {
  assert.equal(resolveCapacity({ policy: policyOf({}), route: ROUTE, stableOverhead: 0 }), undefined)
})

test('C46 stableOverhead 只含 system + 工具声明，注入/图片不参与', () => {
  const tools: readonly ToolSchema[] = [
    { name: 'read', description: 'read a file', parameters: { type: 'object' } },
  ]
  const fromSnapshot = stableOverheadOf({ system: 'abcd', tools })
  assert.equal(fromSnapshot, 1 + stableOverheadOf({ tools }))
  assert.equal(stableOverheadOf(undefined), 0)
  assert.equal(stableOverheadOf({ system: 'abcd' }), 1)
})

test('C46 latestStableSnapshot 跳过 hash-only 快照，取最近一条有内容的', () => {
  const tools: readonly ToolSchema[] = [{ name: 't', description: 'd', parameters: {} }]
  const events = [
    {
      seq: 0,
      time: 1,
      type: 'request/snapshot',
      data: { step: 1, hash: 'a', snapshot: { system: 'old system', injected: ['x'], tools } },
    },
    { seq: 1, time: 2, type: 'request/snapshot', data: { step: 2, hash: 'a' } },
  ] as unknown as readonly RecordEvent[]
  const snapshot = latestStableSnapshot(events)
  assert.equal(snapshot?.system, 'old system')
  assert.deepEqual(snapshot?.tools, tools)
  assert.equal(latestStableSnapshot([]), undefined)
})
