/**
 * 配置契约：挂载期形状校验、默认值、模型覆盖的合并语义。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_HEADROOM_TOKENS,
  DEFAULT_PRUNE_HEAD_RATIO,
  DEFAULT_PRUNE_TOKENS,
  DEFAULT_RETAIN_RATIO,
  DEFAULT_SUMMARY_MAX_TOKENS,
  DEFAULT_THRESHOLD_RATIO,
  PRUNE_MARKER_TOKENS,
  effectivePolicy,
  normalizeCompactionConfig,
} from '../src/index.ts'

/** 断言一次配置校验抛出指定稳定码。 */
function expectInvalid(run: () => unknown, pattern: RegExp): void {
  assert.throws(
    run,
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal((error as { code?: string }).code, 'CONFIG_INVALID')
      assert.match(error.message, pattern)
      return true
    },
  )
}

test('C21 默认值补齐：threshold/headroom/retain/prune/summary/auto', () => {
  const policy = normalizeCompactionConfig(undefined)
  assert.equal(policy.thresholdRatio, DEFAULT_THRESHOLD_RATIO)
  assert.equal(policy.headroomTokens, DEFAULT_HEADROOM_TOKENS)
  assert.equal(policy.retainRatio, DEFAULT_RETAIN_RATIO)
  assert.equal(policy.retainTokens, undefined)
  assert.equal(policy.pruneTokens, DEFAULT_PRUNE_TOKENS)
  assert.equal(policy.pruneHeadRatio, DEFAULT_PRUNE_HEAD_RATIO)
  assert.equal(policy.summary.maxTokens, DEFAULT_SUMMARY_MAX_TOKENS)
  assert.equal(policy.auto, true)
  assert.equal(policy.contextWindow, undefined)
  assert.equal(policy.historyBudgetTokens, undefined)
  assert.deepEqual(policy.modelPolicies, [])
})

test('C21 未知键、互斥项、比例范围与摘要配对都拒绝', () => {
  expectInvalid(() => normalizeCompactionConfig({ bogus: 1 } as never), /unknown key "bogus"/)
  expectInvalid(
    () => normalizeCompactionConfig({ retainTokens: 100, retainRatio: 0.2 } as never),
    /both retainTokens and retainRatio/,
  )
  expectInvalid(() => normalizeCompactionConfig({ thresholdRatio: 0 } as never), /thresholdRatio/)
  expectInvalid(() => normalizeCompactionConfig({ thresholdRatio: 1.2 } as never), /thresholdRatio/)
  expectInvalid(() => normalizeCompactionConfig({ pruneHeadRatio: 1 } as never), /pruneHeadRatio/)
  expectInvalid(() => normalizeCompactionConfig({ auto: 'yes' } as never), /auto must be a boolean/)
  expectInvalid(
    () => normalizeCompactionConfig({ summary: { provider: 'p' } } as never),
    /provided together/,
  )
  expectInvalid(
    () => normalizeCompactionConfig({ summary: { model: 'm' } } as never),
    /provided together/,
  )
})

test('C21 pruneTokens 落在 (0, markerPrice+1] 拒绝，0 与更大值接受', () => {
  expectInvalid(
    () => normalizeCompactionConfig({ pruneTokens: PRUNE_MARKER_TOKENS + 1 } as never),
    /pruneTokens must be 0/,
  )
  assert.equal(normalizeCompactionConfig({ pruneTokens: 0 }).pruneTokens, 0)
  assert.equal(
    normalizeCompactionConfig({ pruneTokens: PRUNE_MARKER_TOKENS + 2 }).pruneTokens,
    PRUNE_MARKER_TOKENS + 2,
  )
})

test('C22 重复的 provider/model 覆盖拒绝', () => {
  expectInvalid(
    () => normalizeCompactionConfig({
      modelPolicies: [
        { provider: 'p', model: 'm', contextWindow: 1000 },
        { provider: 'p', model: 'm', contextWindow: 2000 },
      ],
    } as never),
    /duplicate provider\/model "p\/m"/,
  )
})

test('C22 精确匹配的覆盖生效，其它路由不受影响', () => {
  const policy = normalizeCompactionConfig({
    contextWindow: 100_000,
    historyBudgetTokens: 32_000,
    modelPolicies: [{ provider: 'p', model: 'm', contextWindow: 8_000, thresholdRatio: 0.5 }],
  })
  const matched = effectivePolicy(policy, { provider: 'p', model: 'm' })
  assert.equal(matched.contextWindow, 8_000)
  assert.equal(matched.thresholdRatio, 0.5)
  // 未覆盖的字段沿用全局值。
  assert.equal(matched.historyBudgetTokens, 32_000)
  const other = effectivePolicy(policy, { provider: 'p', model: 'other' })
  assert.equal(other, policy)
  assert.equal(other.contextWindow, 100_000)
})

test('合并保留量覆盖：给固定量清掉比例，给比例清掉固定量', () => {
  const base = normalizeCompactionConfig({ retainRatio: 0.2 })
  const fixed = effectivePolicy(
    normalizeCompactionConfig({
      retainRatio: 0.2,
      modelPolicies: [{ provider: 'p', model: 'm', retainTokens: 512 }],
    }),
    { provider: 'p', model: 'm' },
  )
  assert.equal(base.retainTokens, undefined)
  assert.equal(fixed.retainTokens, 512)
  assert.equal(fixed.retainRatio, 0.2)

  const ratio = effectivePolicy(
    normalizeCompactionConfig({
      retainTokens: 512,
      modelPolicies: [{ provider: 'p', model: 'm', retainRatio: 0.1 }],
    }),
    { provider: 'p', model: 'm' },
  )
  assert.equal(ratio.retainTokens, undefined)
  assert.equal(ratio.retainRatio, 0.1)
})
