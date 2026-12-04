/**
 * 模型价格表与 token 成本：只读本地 `<home>/pricing.json`，不访问任何价格
 * 服务，也不内置任何模型价格。
 *
 * 价格表缺失或非法时是空表，所有模型都按“未知成本”处理：`costOf` 返回
 * `undefined`，`summarizeCost` 只计数、不编造金额。
 *
 * @module @new-harness/llm-pricing
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RecordEvent, RecordEventMap, RecordEventType, TokenUsage } from '@new-harness/record'

/** 单个模型的每百万 token 单价。金额单位由所属 {@link PricingTable.currency} 声明，这里不做换算。 */
export interface ModelPrice {
  /** 每百万输入 token 的价格；必须有限且 ≥ 0。 */
  readonly inputPerMTok: number
  /** 每百万输出 token 的价格；必须有限且 ≥ 0。 */
  readonly outputPerMTok: number
  /** 每百万缓存读取 token 的价格；缺省按输入价计。 */
  readonly cacheReadPerMTok?: number
  /** 每百万缓存写入 token 的价格；缺省按输入价计。 */
  readonly cacheWritePerMTok?: number
}

/** 一份价格表：币种加模型 id 到单价的映射。 */
export interface PricingTable {
  /** 金额单位代码；文件没声明时是 `'USD'`。 */
  readonly currency: string
  /** 模型 id → 单价；文件缺失或条目非法时为空对象。 */
  readonly models: Readonly<Record<string, ModelPrice>>
}

/**
 * 一次计费所依据的 token 用量。
 *
 * 缓存分项是 `inputTokens` 的**子集**（见 README 的假设）：缓存命中/写入的
 * 输入 token 已经数在 `inputTokens` 里，计费时只把这一部分换成缓存价。
 */
export interface UsageTokens extends TokenUsage {
  /** 命中缓存的输入 token；属于 `inputTokens`。 */
  readonly cacheReadTokens?: number
  /** 写入缓存的输入 token；属于 `inputTokens`。 */
  readonly cacheWriteTokens?: number
}

/** 一次用量按单价算出的成本分项，单位与价格表一致。 */
export interface CostBreakdown {
  /** 未命中缓存的输入成本。 */
  readonly input: number
  /** 输出成本。 */
  readonly output: number
  /** 缓存读取成本。 */
  readonly cacheRead: number
  /** 缓存写入成本。 */
  readonly cacheWrite: number
  /** 四项之和。 */
  readonly total: number
}

/** 一次模型调用的用量样本：模型 id 加这次调用的 token 用量。 */
export interface UsageSample {
  /** 模型 id，与价格表的键对应。 */
  readonly model: string
  /** 这次调用的 token 用量。 */
  readonly usage: UsageTokens
}

/** 单个模型的累计成本分项。 */
export interface ModelCostSummary {
  /** 模型 id。 */
  readonly model: string
  /** 归到这个模型的调用次数。 */
  readonly calls: number
  /** 累计输入 token（含缓存分项）。 */
  readonly inputTokens: number
  /** 累计输出 token。 */
  readonly outputTokens: number
  /** 累计缓存读取 token。 */
  readonly cacheReadTokens: number
  /** 累计缓存写入 token。 */
  readonly cacheWriteTokens: number
  /** 累计未缓存输入成本。 */
  readonly input: number
  /** 累计输出成本。 */
  readonly output: number
  /** 累计缓存读取成本。 */
  readonly cacheRead: number
  /** 累计缓存写入成本。 */
  readonly cacheWrite: number
  /** 四项累计之和。 */
  readonly total: number
}

/** 一个没有价格的模型被引用了多少次。 */
export interface UnknownModelCount {
  /** 模型 id。 */
  readonly model: string
  /** 归到这个模型、但查不到价格的调用次数。 */
  readonly calls: number
}

/** 按模型聚合的成本结果。 */
export interface CostSummary {
  /** 金额单位代码，来自价格表。 */
  readonly currency: string
  /** 有价格的模型，按模型 id 升序；没有金额的模型不在这里。 */
  readonly models: readonly ModelCostSummary[]
  /** 有价格的模型成本之和。 */
  readonly total: number
  /** 查不到价格的模型，按模型 id 升序。 */
  readonly unknownModels: readonly UnknownModelCount[]
  /** 查不到价格的调用总数。 */
  readonly unknownCalls: number
}

/** 价格表在 home 下的文件名。 */
const PRICING_FILE = 'pricing.json'

/** 文件没声明币种时的默认值。 */
const DEFAULT_CURRENCY = 'USD'

/** 成本保留的小数位数。 */
const COST_SCALE = 1_000_000

/** 读不到价格表时共用的空表。 */
const EMPTY_TABLE: PricingTable = Object.freeze({
  currency: DEFAULT_CURRENCY,
  models: Object.freeze({}),
})

/**
 * 把金额四舍五入到 6 位小数。
 * @param value - 未取整的金额。
 * @returns 取整后的金额。
 */
function roundCost(value: number): number {
  return Math.round(value * COST_SCALE) / COST_SCALE
}

/**
 * 把一个 token 数收敛成非负有限数；缺失、负值与非有限值都当 0。
 * @param value - 原始 token 数。
 * @returns 可用于计算的值。
 */
function tokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * 校验一个价格数字。
 * @param value - JSON 里的原始值。
 * @returns 是有限非负数时为 true。
 */
function isPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * 校验一个普通对象（非 null、非数组）。
 * @param value - JSON 里的原始值。
 * @returns 是普通对象时为 true。
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 校验一个模型条目。
 *
 * 输入、输出价必须存在且合法；缓存价可以缺省，但一旦出现就必须合法——
 * 否则整条丢弃，不猜测缺失字段。
 * @param value - JSON 里的原始条目。
 * @returns 合法的单价；条目非法时为 undefined。
 */
function readPrice(value: unknown): ModelPrice | undefined {
  if (!isPlainObject(value)) return undefined
  const inputPerMTok = value.inputPerMTok
  const outputPerMTok = value.outputPerMTok
  if (!isPrice(inputPerMTok) || !isPrice(outputPerMTok)) return undefined
  const price: {
    inputPerMTok: number
    outputPerMTok: number
    cacheReadPerMTok?: number
    cacheWritePerMTok?: number
  } = { inputPerMTok, outputPerMTok }
  const cacheRead = value.cacheReadPerMTok
  const cacheWrite = value.cacheWritePerMTok
  if (cacheRead !== undefined) {
    if (!isPrice(cacheRead)) return undefined
    price.cacheReadPerMTok = cacheRead
  }
  if (cacheWrite !== undefined) {
    if (!isPrice(cacheWrite)) return undefined
    price.cacheWritePerMTok = cacheWrite
  }
  return Object.freeze(price)
}

/**
 * 把价格表文本解析成表。
 * @param text - 文件内容；读取失败时是 undefined。
 * @returns 校验后的价格表；缺失或损坏时是空表。
 */
function parsePricing(text: string | undefined): PricingTable {
  if (text === undefined) return EMPTY_TABLE
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return EMPTY_TABLE
  }
  if (!isPlainObject(parsed)) return EMPTY_TABLE
  const rawCurrency = parsed.currency
  const currency = typeof rawCurrency === 'string' && rawCurrency.trim() !== ''
    ? rawCurrency.trim()
    : DEFAULT_CURRENCY
  const models: Record<string, ModelPrice> = {}
  if (isPlainObject(parsed.models)) {
    for (const [model, raw] of Object.entries(parsed.models)) {
      const price = readPrice(raw)
      if (price !== undefined) models[model] = price
    }
  }
  return Object.freeze({ currency, models: Object.freeze(models) })
}

/**
 * 读取 `<home>/pricing.json`。
 *
 * 文件缺失、不可读或 JSON 损坏都返回空表；单个模型条目只要价格字段不是
 * 有限非负数就丢弃，其余条目照常保留。这里只读本地文件，不访问网络。
 * @param home - harness home 目录（`@new-harness/home-paths` 的 `resolveHarnessHome()`）。
 * @returns 校验后的价格表；读不到时是 `{ currency: 'USD', models: {} }`。
 */
export function loadPricing(home: string): PricingTable {
  let text: string | undefined
  try {
    text = readFileSync(join(home, PRICING_FILE), 'utf8')
  } catch {
    text = undefined
  }
  return parsePricing(text)
}

/**
 * 把一次用量拆成计费用的非负 token 数：未缓存输入、缓存读取、缓存写入与输出。
 *
 * 缓存分项按 `inputTokens` 的子集处理，超出部分夹到输入总量以内；负值按 0。
 * @param usage - 原始用量。
 * @returns 四个可参与乘法计算的 token 数。
 */
function cacheSplit(usage: UsageTokens): {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
} {
  const inputTokens = tokenCount(usage.inputTokens)
  const cacheReadTokens = Math.min(tokenCount(usage.cacheReadTokens), inputTokens)
  const cacheWriteTokens = Math.min(tokenCount(usage.cacheWriteTokens), inputTokens - cacheReadTokens)
  return { inputTokens, outputTokens: tokenCount(usage.outputTokens), cacheReadTokens, cacheWriteTokens }
}

/**
 * 按单价计算一次用量的成本分项。
 *
 * 未缓存输入 = `inputTokens` − 缓存读取 − 缓存写入；缓存分项各乘缓存价，
 * 缓存价缺失时回退到输入价。每个分项各自保留 6 位小数，`total` 是四个
 * 已取整分项之和再取整。
 * @param usage - 这次调用的 token 用量。
 * @param price - 该模型单价；`undefined` 表示未知模型。
 * @returns 成本分项；没有价格时为 `undefined`（不猜价）。
 */
export function costOf(usage: UsageTokens, price: ModelPrice | undefined): CostBreakdown | undefined {
  if (price === undefined) return undefined
  const split = cacheSplit(usage)
  const plainInputTokens = split.inputTokens - split.cacheReadTokens - split.cacheWriteTokens
  const input = roundCost((plainInputTokens * price.inputPerMTok) / COST_SCALE)
  const output = roundCost((split.outputTokens * price.outputPerMTok) / COST_SCALE)
  const cacheRead = roundCost(
    (split.cacheReadTokens * (price.cacheReadPerMTok ?? price.inputPerMTok)) / COST_SCALE,
  )
  const cacheWrite = roundCost(
    (split.cacheWriteTokens * (price.cacheWritePerMTok ?? price.inputPerMTok)) / COST_SCALE,
  )
  return Object.freeze({
    input,
    output,
    cacheRead,
    cacheWrite,
    total: roundCost(input + output + cacheRead + cacheWrite),
  })
}

/**
 * 读一条 event 的数据；类型不匹配时返回 undefined。
 *
 * `RecordEvent` 的 `data` 没有按 `type` 收窄，这里用一次断言的窄化替代。
 * @param event - 任意已提交事件。
 * @param type - 期望的事件类型。
 * @returns 类型匹配时的事件数据。
 */
function dataOf<T extends RecordEventType>(event: RecordEvent, type: T): RecordEventMap[T] | undefined {
  return event.type === type ? event.data as RecordEventMap[T] : undefined
}

/**
 * 把 record 事件序列压成用量样本。
 *
 * `request/header` 记住当步的模型；之后带 `usage` 的 `assistant/message`
 * 与失败/取消的 `assistant/attempt` 都归到这个模型。失败调用同样花了 token，
 * 不能因为没有成功回复就不计成本。没有前置 `request/header` 的用量无法归属，
 * 直接跳过；没有 `usage` 的 attempt 不产生样本（不按 0 计一次调用）。
 * `surface:'replace'` 隐藏的区间仍然计入：token 已经花掉，隐藏不退还成本。
 * @param events - 按 seq 递增的 record 事件。
 * @returns 按事件顺序排列的样本；没有用量的事件不产生样本。
 */
export function samplesFromEvents(events: readonly RecordEvent[]): UsageSample[] {
  const samples: UsageSample[] = []
  let model: string | undefined
  for (const event of events) {
    const header = dataOf(event, 'request/header')
    if (header !== undefined) {
      model = header.model
      continue
    }
    const message = dataOf(event, 'assistant/message')
    if (message !== undefined) {
      if (message.usage !== undefined && model !== undefined) {
        samples.push(Object.freeze({ model, usage: message.usage }))
      }
      continue
    }
    const attempt = dataOf(event, 'assistant/attempt')
    if (attempt === undefined || attempt.usage === undefined || model === undefined) continue
    samples.push(Object.freeze({ model, usage: attempt.usage }))
  }
  return samples
}

/** 聚合过程中可变的单个模型累计值。 */
interface ModelCostAccumulator {
  /** 模型 id。 */
  model: string
  /** 调用次数。 */
  calls: number
  /** 累计输入 token（含缓存分项）。 */
  inputTokens: number
  /** 累计输出 token。 */
  outputTokens: number
  /** 累计缓存读取 token。 */
  cacheReadTokens: number
  /** 累计缓存写入 token。 */
  cacheWriteTokens: number
  /** 累计未缓存输入成本。 */
  input: number
  /** 累计输出成本。 */
  output: number
  /** 累计缓存读取成本。 */
  cacheRead: number
  /** 累计缓存写入成本。 */
  cacheWrite: number
  /** 四项累计之和。 */
  total: number
}

/**
 * 新建一个空累计值。
 * @param model - 模型 id。
 * @returns 全零累计值。
 */
function emptyAccumulator(model: string): ModelCostAccumulator {
  return {
    model,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  }
}

/**
 * 按模型聚合成本。
 *
 * 价格表里没有的模型不产生金额，只累加 {@link CostSummary.unknownModels}
 * 与 {@link CostSummary.unknownCalls}；有价格的模型按模型 id 升序返回，
 * {@link CostSummary.total} 是这些模型 `total` 之和。
 * @param samples - `samplesFromEvents()` 的输出或等价的用量样本。
 * @param pricing - `loadPricing()` 返回的价格表。
 * @returns 币种、按模型的分项与总额、未知模型计数。
 */
export function summarizeCost(samples: readonly UsageSample[], pricing: PricingTable): CostSummary {
  const known = new Map<string, ModelCostAccumulator>()
  const unknown = new Map<string, number>()
  for (const sample of samples) {
    const price = pricing.models[sample.model]
    if (price === undefined) {
      unknown.set(sample.model, (unknown.get(sample.model) ?? 0) + 1)
      continue
    }
    const cost = costOf(sample.usage, price)
    if (cost === undefined) continue
    const entry = known.get(sample.model) ?? emptyAccumulator(sample.model)
    const split = cacheSplit(sample.usage)
    entry.calls += 1
    entry.inputTokens += split.inputTokens
    entry.outputTokens += split.outputTokens
    entry.cacheReadTokens += split.cacheReadTokens
    entry.cacheWriteTokens += split.cacheWriteTokens
    entry.input += cost.input
    entry.output += cost.output
    entry.cacheRead += cost.cacheRead
    entry.cacheWrite += cost.cacheWrite
    entry.total += cost.total
    known.set(sample.model, entry)
  }
  const models = [...known.values()]
    .sort((left, right) => left.model.localeCompare(right.model))
    .map((entry) => Object.freeze({
      model: entry.model,
      calls: entry.calls,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheWriteTokens: entry.cacheWriteTokens,
      input: roundCost(entry.input),
      output: roundCost(entry.output),
      cacheRead: roundCost(entry.cacheRead),
      cacheWrite: roundCost(entry.cacheWrite),
      total: roundCost(entry.total),
    }))
  const unknownModels = [...unknown.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([model, calls]) => Object.freeze({ model, calls }))
  return Object.freeze({
    currency: pricing.currency,
    models: Object.freeze(models),
    total: roundCost(models.reduce((sum, entry) => sum + entry.total, 0)),
    unknownModels: Object.freeze(unknownModels),
    unknownCalls: unknownModels.reduce((sum, entry) => sum + entry.calls, 0),
  })
}
