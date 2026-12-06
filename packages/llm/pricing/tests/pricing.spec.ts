/**
 * pricing 包的契约测试：价格表解析与条目校验、成本分项数学、按模型聚合
 * 与未知模型计数。全部是本地计算，不涉及网络与真实价格。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { costOf, loadPricing, samplesFromEvents, summarizeCost } from '../src/index.ts'
import type {
  CostBreakdown,
  ModelPrice,
  PricingTable,
  UsageSample,
  UsageTokens,
} from '../src/index.ts'
import type { RecordEvent } from '@new-harness/record'

/** 在临时目录里写一个 pricing.json；content 为 undefined 时不建文件。 */
function homeWith(content: string | undefined): string {
  const home = mkdtempSync(join(tmpdir(), 'llm-pricing-'))
  if (content !== undefined) writeFileSync(join(home, 'pricing.json'), content)
  return home
}

/** 构造一条 request/header 事件；它不再参与用量归属。 */
function header(seq: number, model: string): RecordEvent<'request/header'> {
  return { seq, time: seq, type: 'request/header', data: { step: 1, provider: 'stub', model } }
}

/** 构造一条 assistant/message 事件；回复上不再有 usage。 */
function reply(seq: number): RecordEvent<'assistant/message'> {
  return { seq, time: seq, type: 'assistant/message', data: { content: 'ok' } }
}

/**
 * 构造一条 assistant/attempt 事件：一次真实 provider 调用一条。
 * @param seq - 序号。
 * @param usage - 这次调用带回的计量；省略表示没带回。
 * @param model - 这次真实落到的模型；默认 `m-a`。
 * @param provider - 这次真实落到的 provider；默认 `stub`。
 * @param outcome - 这次调用的结局。
 * @returns attempt 事件。
 */
function attempt(
  seq: number,
  usage?: UsageTokens,
  model = 'm-a',
  provider = 'stub',
  outcome: 'completed' | 'failed' | 'cancelled' = 'completed',
): RecordEvent<'assistant/attempt'> {
  return {
    seq,
    time: seq,
    type: 'assistant/attempt',
    data: {
      step: 1,
      attempt: 1,
      provider,
      model,
      outcome,
      ...(outcome === 'completed' ? {} : { error: 'PROVIDER_ERROR: boom' }),
      ...(usage === undefined ? {} : { usage }),
    },
  }
}

/** 断言一次成本分项。 */
function assertCost(actual: CostBreakdown | undefined, expected: CostBreakdown): void {
  assert.ok(actual !== undefined)
  assert.deepEqual({ ...actual }, expected)
}

test('loadPricing 解析币种、模型与缓存价', (t) => {
  const home = homeWith(JSON.stringify({
    currency: 'USD',
    models: {
      a: { inputPerMTok: 1, outputPerMTok: 2 },
      b: { inputPerMTok: 0.5, outputPerMTok: 1.5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 0.8 },
    },
  }))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  assert.deepEqual({ ...loadPricing(home) }, {
    currency: 'USD',
    models: {
      a: { inputPerMTok: 1, outputPerMTok: 2 },
      b: { inputPerMTok: 0.5, outputPerMTok: 1.5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 0.8 },
    },
  })
})

test('loadPricing 缺失文件返回 USD 空表', (t) => {
  const home = homeWith(undefined)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  assert.deepEqual({ ...loadPricing(home) }, { currency: 'USD', models: {} })
})

test('loadPricing 坏 JSON 与非对象顶层返回空表', (t) => {
  const broken = homeWith('{ not json')
  const array = homeWith('[]')
  t.after(() => {
    rmSync(broken, { recursive: true, force: true })
    rmSync(array, { recursive: true, force: true })
  })
  assert.deepEqual({ ...loadPricing(broken) }, { currency: 'USD', models: {} })
  assert.deepEqual({ ...loadPricing(array) }, { currency: 'USD', models: {} })
})

test('loadPricing 丢弃非法条目并保留合法条目', (t) => {
  const home = homeWith(JSON.stringify({
    currency: 'USD',
    models: {
      ok: { inputPerMTok: 1, outputPerMTok: 2 },
      extra: { inputPerMTok: 1, outputPerMTok: 2, note: 'ignored' },
      negative: { inputPerMTok: -1, outputPerMTok: 2 },
      missing: { inputPerMTok: 1 },
      stringPrice: { inputPerMTok: '1', outputPerMTok: 2 },
      badCache: { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: -0.1 },
      nothing: null,
    },
  }))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const table = loadPricing(home)
  assert.deepEqual(Object.keys(table.models).sort(), ['extra', 'ok'])
  assert.equal(table.currency, 'USD')
})

test('loadPricing 没有币种或币种为空时回落到 USD', (t) => {
  const missing = homeWith(JSON.stringify({ models: {} }))
  const blank = homeWith(JSON.stringify({ currency: '   ', models: {} }))
  t.after(() => {
    rmSync(missing, { recursive: true, force: true })
    rmSync(blank, { recursive: true, force: true })
  })
  assert.equal(loadPricing(missing).currency, 'USD')
  assert.equal(loadPricing(blank).currency, 'USD')
})

test('costOf 在未知模型上返回 undefined', () => {
  assert.equal(costOf({ inputTokens: 1_000, outputTokens: 1_000 }, undefined), undefined)
})

test('costOf 计算输入与输出成本', () => {
  const price: ModelPrice = { inputPerMTok: 3, outputPerMTok: 6 }
  assertCost(costOf({ inputTokens: 1_000_000, outputTokens: 500_000 }, price), {
    input: 3,
    output: 3,
    cacheRead: 0,
    cacheWrite: 0,
    total: 6,
  })
})

test('costOf 把缓存 token 当输入的子集分项计价', () => {
  const price: ModelPrice = {
    inputPerMTok: 2,
    outputPerMTok: 8,
    cacheReadPerMTok: 0.5,
    cacheWritePerMTok: 4,
  }
  assertCost(costOf({
    inputTokens: 1_000_000,
    outputTokens: 250_000,
    cacheReadTokens: 600_000,
    cacheWriteTokens: 100_000,
  }, price), {
    input: 0.6,
    output: 2,
    cacheRead: 0.3,
    cacheWrite: 0.4,
    total: 3.3,
  })
})

test('costOf 在缓存价缺失时回退到输入价', () => {
  const price: ModelPrice = { inputPerMTok: 2, outputPerMTok: 8 }
  assertCost(costOf({
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 400_000,
  }, price), {
    input: 1.2,
    output: 0,
    cacheRead: 0.8,
    cacheWrite: 0,
    total: 2,
  })
})

test('costOf 把超出输入总量的缓存 token 夹到输入以内', () => {
  const price: ModelPrice = { inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: 0.25 }
  assertCost(costOf({
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 3_000_000,
    cacheWriteTokens: 500_000,
  }, price), {
    input: 0,
    output: 0,
    cacheRead: 0.25,
    cacheWrite: 0,
    total: 0.25,
  })
})

test('costOf 把负值与非有限 token 数当 0', () => {
  const price: ModelPrice = { inputPerMTok: 1, outputPerMTok: 1 }
  assertCost(costOf({
    inputTokens: -5,
    outputTokens: Number.NaN,
    cacheReadTokens: -100,
  }, price), {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  })
})

test('costOf 把成本保留 6 位小数', () => {
  const price: ModelPrice = { inputPerMTok: 1, outputPerMTok: 0.333333 }
  assertCost(costOf({ inputTokens: 1, outputTokens: 1 }, price), {
    input: 0.000001,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0.000001,
  })
})

test('samplesFromEvents 只从 attempt 取样，模型与 provider 取真实路由', () => {
  const samples = samplesFromEvents([
    header(0, 'm-ignored'),
    reply(1),
    attempt(2, { inputTokens: 10, outputTokens: 5 }),
    header(3, 'm-ignored-too'),
    attempt(4, { inputTokens: 20, outputTokens: 7 }, 'm-b', 'other'),
  ])
  assert.deepEqual(samples, [
    { provider: 'stub', model: 'm-a', usage: { inputTokens: 10, outputTokens: 5 } },
    { provider: 'other', model: 'm-b', usage: { inputTokens: 20, outputTokens: 7 } },
  ] satisfies UsageSample[])
})

test('samplesFromEvents 收集失败/取消尝试的 usage，没有 usage 的 attempt 不计', () => {
  const samples = samplesFromEvents([
    header(0, 'm-a'),
    attempt(1, { inputTokens: 3, outputTokens: 2 }, 'm-a', 'stub', 'failed'),
    attempt(2), // 没带回计量：不产生样本
    attempt(3, { inputTokens: 7, outputTokens: 1 }, 'm-b', 'backup', 'cancelled'),
  ])
  assert.deepEqual(samples, [
    { provider: 'stub', model: 'm-a', usage: { inputTokens: 3, outputTokens: 2 } },
    { provider: 'backup', model: 'm-b', usage: { inputTokens: 7, outputTokens: 1 } },
  ] satisfies UsageSample[])
})

test('fallback 后金额归真实模型；带 usage 的失败调用按正常调用计价', () => {
  const pricing: PricingTable = {
    currency: 'USD',
    models: { 'm-a': { inputPerMTok: 1, outputPerMTok: 2 } },
  }
  const summary = summarizeCost(samplesFromEvents([
    header(0, 'm-a'),
    attempt(1, { inputTokens: 1_000_000, outputTokens: 0 }, 'm-a', 'primary', 'failed'),
    attempt(2, { inputTokens: 1_000_000, outputTokens: 0 }, 'm-a', 'backup', 'completed'),
    attempt(3, { inputTokens: 1_000_000, outputTokens: 0 }, 'm-c', 'backup', 'completed'),
  ]), pricing)
  assert.equal(summary.models[0]?.calls, 2)
  assert.equal(summary.models[0]?.total, 2)
  assert.equal(summary.unknownModels[0]?.model, 'm-c')
  assert.equal(summary.unknownCalls, 1)
})

test('summarizeCost 按模型聚合调用数、token 与分项', () => {
  const pricing: PricingTable = {
    currency: 'USD',
    models: { 'm-a': { inputPerMTok: 1, outputPerMTok: 2 } },
  }
  const summary = summarizeCost([
    { provider: 'p', model: 'm-a', usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 } },
    { provider: 'p', model: 'm-a', usage: { inputTokens: 0, outputTokens: 1_000_000 } },
    { provider: 'p', model: 'm-c', usage: { inputTokens: 10, outputTokens: 10 } },
    { provider: 'p', model: 'm-c', usage: { inputTokens: 10, outputTokens: 10 } },
  ], pricing)
  assert.deepEqual({ ...summary }, {
    currency: 'USD',
    models: [{
      model: 'm-a',
      calls: 2,
      inputTokens: 1_000_000,
      outputTokens: 2_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      input: 1,
      output: 4,
      cacheRead: 0,
      cacheWrite: 0,
      total: 5,
    }],
    total: 5,
    unknownModels: [{ model: 'm-c', calls: 2 }],
    unknownCalls: 2,
  })
})

test('summarizeCost 在空表上只剩未知模型计数', () => {
  const summary = summarizeCost([
    { provider: 'p', model: 'm-a', usage: { inputTokens: 1_000, outputTokens: 1_000 } },
  ], loadPricing(homeWith(undefined)))
  assert.deepEqual({ ...summary }, {
    currency: 'USD',
    models: [],
    total: 0,
    unknownModels: [{ model: 'm-a', calls: 1 }],
    unknownCalls: 1,
  })
})

test('summarizeCost 对空样本返回零总额并保留币种', () => {
  const summary = summarizeCost([], { currency: 'EUR', models: {} })
  assert.deepEqual({ ...summary }, {
    currency: 'EUR',
    models: [],
    total: 0,
    unknownModels: [],
    unknownCalls: 0,
  })
})
