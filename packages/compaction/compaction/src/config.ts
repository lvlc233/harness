/**
 * compaction 配置：挂载期形状校验、默认值补齐，以及按 route 解析生效策略。
 *
 * 形状错误（未知键、类型、互斥、比例范围、修剪阈值不可用）在这里直接失败；
 * 依赖模型输出上限的数值自洽不在这一层，见 `capacity.ts`。
 *
 * @module @new-harness/compaction/config
 */

import type { ModelRoute } from '@new-harness/llm'
import { PRUNE_MARKER_TOKENS } from './prune.ts'
import type {
  CompactionConfig,
  ResolvedCompactionPolicy,
  ResolvedModelPolicy,
  ResolvedSummaryConfig,
} from './types.ts'
import { CompactionError } from './types.ts'

/** 默认触发比例。 */
export const DEFAULT_THRESHOLD_RATIO = 0.8

/** 默认输出与安全余量。 */
export const DEFAULT_HEADROOM_TOKENS = 8_192

/** 默认按比例保留的原文。 */
export const DEFAULT_RETAIN_RATIO = 0.16

/** 默认单条 tool 结果修剪阈值。 */
export const DEFAULT_PRUNE_TOKENS = 2_048

/** 默认修剪预算里留给开头的比例。 */
export const DEFAULT_PRUNE_HEAD_RATIO = 0.75

/** 默认摘要输出上限。 */
export const DEFAULT_SUMMARY_MAX_TOKENS = 2_048

/** 默认策略历史预算；不冒充模型窗口。 */
export const DEFAULT_HISTORY_BUDGET_TOKENS = 32_000

/**
 * compaction 配置的 JSON Schema（draft 2020-12）。
 *
 * 与 {@link normalizeCompactionConfig} 的挂载期校验一一对应：未知键拒绝、整数与
 * 比例区间、`retainTokens` 与 `retainRatio` 互斥、`summary.provider` 与
 * `summary.model` 同给或同缺、`pruneTokens` 只能是 0 或大于标记价加一、
 * `modelPolicies` 的每一项形状与全局同名键同规则。
 *
 * 装配层只引用这一个常量：`bundle/host` 的 compaction 行 `configSchema` 与
 * `boot/profile` 的 catalog 都用它，不各写一份。
 */
export const COMPACTION_CONFIG_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  // 两个保留量来源互斥；同时出现是配置错误。
  not: Object.freeze({ required: Object.freeze(['retainTokens', 'retainRatio']) }),
  properties: Object.freeze({
    contextWindow: Object.freeze({ type: 'integer', minimum: 1 }),
    historyBudgetTokens: Object.freeze({ type: 'integer', minimum: 1 }),
    thresholdRatio: Object.freeze({ type: 'number', exclusiveMinimum: 0, maximum: 1 }),
    headroomTokens: Object.freeze({ type: 'integer', minimum: 0 }),
    retainTokens: Object.freeze({ type: 'integer', minimum: 1 }),
    retainRatio: Object.freeze({ type: 'number', exclusiveMinimum: 0, maximum: 1 }),
    // 0 关闭修剪；其它取值必须大于「标记价 + 1」，否则没有正收益。
    pruneTokens: Object.freeze({
      type: 'integer',
      minimum: 0,
      not: Object.freeze({ type: 'integer', minimum: 1, maximum: PRUNE_MARKER_TOKENS + 1 }),
    }),
    pruneHeadRatio: Object.freeze({ type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 }),
    summary: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: Object.freeze({
        provider: Object.freeze({ type: 'string', minLength: 1 }),
        model: Object.freeze({ type: 'string', minLength: 1 }),
        maxTokens: Object.freeze({ type: 'integer', minimum: 1 }),
        contextWindow: Object.freeze({ type: 'integer', minimum: 1 }),
      }),
      // provider 与 model 必须同给或同缺。
      dependentRequired: Object.freeze({
        provider: Object.freeze(['model']),
        model: Object.freeze(['provider']),
      }),
    }),
    auto: Object.freeze({ type: 'boolean' }),
    modelPolicies: Object.freeze({
      type: 'array',
      items: Object.freeze({
        type: 'object',
        additionalProperties: false,
        required: Object.freeze(['provider', 'model']),
        not: Object.freeze({ required: Object.freeze(['retainTokens', 'retainRatio']) }),
        properties: Object.freeze({
          provider: Object.freeze({ type: 'string', minLength: 1 }),
          model: Object.freeze({ type: 'string', minLength: 1 }),
          contextWindow: Object.freeze({ type: 'integer', minimum: 1 }),
          historyBudgetTokens: Object.freeze({ type: 'integer', minimum: 1 }),
          thresholdRatio: Object.freeze({ type: 'number', exclusiveMinimum: 0, maximum: 1 }),
          headroomTokens: Object.freeze({ type: 'integer', minimum: 0 }),
          retainTokens: Object.freeze({ type: 'integer', minimum: 1 }),
          retainRatio: Object.freeze({ type: 'number', exclusiveMinimum: 0, maximum: 1 }),
          pruneTokens: Object.freeze({
            type: 'integer',
            minimum: 0,
            not: Object.freeze({ type: 'integer', minimum: 1, maximum: PRUNE_MARKER_TOKENS + 1 }),
          }),
        }),
      }),
    }),
  }),
})

const ROOT_KEYS = [
  'contextWindow',
  'historyBudgetTokens',
  'thresholdRatio',
  'headroomTokens',
  'retainTokens',
  'retainRatio',
  'pruneTokens',
  'pruneHeadRatio',
  'summary',
  'auto',
  'modelPolicies',
] as const

const MODEL_POLICY_KEYS = [
  'provider',
  'model',
  'contextWindow',
  'historyBudgetTokens',
  'thresholdRatio',
  'headroomTokens',
  'retainTokens',
  'retainRatio',
  'pruneTokens',
] as const

const SUMMARY_KEYS = ['provider', 'model', 'maxTokens', 'contextWindow'] as const

/**
 * 抛一个配置错误。
 * @param message - 说明，必须点名出错的键与值。
 * @returns 永不返回。
 */
function invalid(message: string): never {
  throw new CompactionError('CONFIG_INVALID', message)
}

/**
 * 拒绝一个对象里的未知键。
 * @param value - 配置对象。
 * @param allowed - 这一层允许的键。
 * @param where - 错误信息里的位置。
 */
function assertKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${where} has unknown key "${key}"; allowed keys are ${allowed.join(', ')}`)
    }
  }
}

/**
 * 判断一个值是否是普通对象。
 * @param value - 任意值。
 * @returns 非 null、非数组的对象时为 true。
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 校验一个可选的正整数。
 * @param value - 候选值。
 * @param where - 错误信息里的键名。
 * @param options - `allowZero` 允许 0（headroom），否则必须 > 0。
 * @returns 校验后的数字；缺省时返回 undefined。
 */
function optionalPositiveInteger(
  value: unknown,
  where: string,
  options: { readonly allowZero?: boolean } = {},
): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    invalid(`${where} must be an integer, got ${String(value)}`)
  }
  const floor = options.allowZero === true ? 0 : 1
  if (value < floor) invalid(`${where} must be >= ${floor}, got ${value}`)
  return value
}

/**
 * 校验一个可选比例。
 * @param value - 候选值。
 * @param where - 错误信息里的键名。
 * @param upperInclusive - 是否允许等于 1。
 * @returns 校验后的比例；缺省时返回 undefined。
 */
function optionalRatio(value: unknown, where: string, upperInclusive: boolean): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    invalid(`${where} must be a number in (0,${upperInclusive ? '1]' : '1)'}, got ${String(value)}`)
  }
  if (upperInclusive ? value > 1 : value >= 1) {
    invalid(`${where} must be a number in (0,${upperInclusive ? '1]' : '1)'}, got ${value}`)
  }
  return value
}

/**
 * 校验保留量配置：`retainTokens` 与 `retainRatio` 互斥。
 * @param value - 配置对象。
 * @param where - 错误信息里的位置。
 */
function assertRetainExclusive(value: Record<string, unknown>, where: string): void {
  if (value.retainTokens !== undefined && value.retainRatio !== undefined) {
    invalid(`${where} cannot set both retainTokens and retainRatio`)
  }
}

/**
 * 校验摘要配置。
 * @param raw - 原始 `summary` 值。
 * @returns 补好默认值的摘要配置。
 */
function normalizeSummary(raw: unknown): ResolvedSummaryConfig {
  if (raw === undefined) {
    return Object.freeze({ maxTokens: DEFAULT_SUMMARY_MAX_TOKENS })
  }
  if (!isPlainObject(raw)) invalid('summary must be an object')
  assertKeys(raw, SUMMARY_KEYS, 'summary')
  const provider = raw.provider
  const model = raw.model
  if ((provider === undefined) !== (model === undefined)) {
    invalid('summary.provider and summary.model must be provided together or both omitted')
  }
  if (provider !== undefined && (typeof provider !== 'string' || provider.trim() === '')) {
    invalid('summary.provider must be a non-empty string when present')
  }
  if (model !== undefined && (typeof model !== 'string' || model.trim() === '')) {
    invalid('summary.model must be a non-empty string when present')
  }
  const maxTokens = optionalPositiveInteger(raw.maxTokens, 'summary.maxTokens') ?? DEFAULT_SUMMARY_MAX_TOKENS
  const contextWindow = optionalPositiveInteger(raw.contextWindow, 'summary.contextWindow')
  return Object.freeze({
    ...(provider === undefined ? {} : { provider: provider as string }),
    ...(model === undefined ? {} : { model: model as string }),
    maxTokens,
    ...(contextWindow === undefined ? {} : { contextWindow }),
  })
}

/**
 * 校验一条模型覆盖。
 * @param raw - 原始数组项。
 * @param index - 数组下标，只用于错误信息。
 * @returns 校验后的覆盖。
 */
function normalizeModelPolicy(raw: unknown, index: number): ResolvedModelPolicy {
  const where = `modelPolicies[${index}]`
  if (!isPlainObject(raw)) invalid(`${where} must be an object`)
  assertKeys(raw, MODEL_POLICY_KEYS, where)
  if (typeof raw.provider !== 'string' || raw.provider.trim() === '') {
    invalid(`${where}.provider must be a non-empty string`)
  }
  if (typeof raw.model !== 'string' || raw.model.trim() === '') {
    invalid(`${where}.model must be a non-empty string`)
  }
  assertRetainExclusive(raw, where)
  const contextWindow = optionalPositiveInteger(raw.contextWindow, `${where}.contextWindow`)
  const historyBudgetTokens = optionalPositiveInteger(raw.historyBudgetTokens, `${where}.historyBudgetTokens`)
  const thresholdRatio = optionalRatio(raw.thresholdRatio, `${where}.thresholdRatio`, true)
  const headroomTokens = optionalPositiveInteger(raw.headroomTokens, `${where}.headroomTokens`, { allowZero: true })
  const retainTokens = optionalPositiveInteger(raw.retainTokens, `${where}.retainTokens`)
  const retainRatio = optionalRatio(raw.retainRatio, `${where}.retainRatio`, true)
  const pruneTokens = optionalPositiveInteger(raw.pruneTokens, `${where}.pruneTokens`, { allowZero: true })
  if (pruneTokens !== undefined && pruneTokens !== 0 && pruneTokens <= PRUNE_MARKER_TOKENS + 1) {
    invalid(
      `${where}.pruneTokens must be 0 (disabled) or greater than ${PRUNE_MARKER_TOKENS + 1} `
        + `(marker price ${PRUNE_MARKER_TOKENS} plus 1), got ${pruneTokens}`,
    )
  }
  return Object.freeze({
    provider: raw.provider,
    model: raw.model,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(historyBudgetTokens === undefined ? {} : { historyBudgetTokens }),
    ...(thresholdRatio === undefined ? {} : { thresholdRatio }),
    ...(headroomTokens === undefined ? {} : { headroomTokens }),
    ...(retainTokens === undefined ? {} : { retainTokens }),
    ...(retainRatio === undefined ? {} : { retainRatio }),
    ...(pruneTokens === undefined ? {} : { pruneTokens }),
  })
}

/**
 * 校验并补默认值。
 * @param config - 挂载期给出的配置；`undefined` 视为空配置。
 * @returns 生效的全局策略。
 */
export function normalizeCompactionConfig(config: CompactionConfig | undefined): ResolvedCompactionPolicy {
  const raw: unknown = config ?? {}
  if (!isPlainObject(raw)) invalid('compaction config must be an object')
  assertKeys(raw, ROOT_KEYS, 'compaction config')
  assertRetainExclusive(raw, 'compaction config')
  const contextWindow = optionalPositiveInteger(raw.contextWindow, 'contextWindow')
  const historyBudgetTokens = optionalPositiveInteger(raw.historyBudgetTokens, 'historyBudgetTokens')
  const thresholdRatio = optionalRatio(raw.thresholdRatio, 'thresholdRatio', true) ?? DEFAULT_THRESHOLD_RATIO
  const headroomTokens = optionalPositiveInteger(raw.headroomTokens, 'headroomTokens', { allowZero: true })
    ?? DEFAULT_HEADROOM_TOKENS
  const retainTokens = optionalPositiveInteger(raw.retainTokens, 'retainTokens')
  const retainRatio = optionalRatio(raw.retainRatio, 'retainRatio', true) ?? DEFAULT_RETAIN_RATIO
  const pruneTokens = optionalPositiveInteger(raw.pruneTokens, 'pruneTokens', { allowZero: true })
    ?? DEFAULT_PRUNE_TOKENS
  if (pruneTokens !== 0 && pruneTokens <= PRUNE_MARKER_TOKENS + 1) {
    invalid(
      `pruneTokens must be 0 (disabled) or greater than ${PRUNE_MARKER_TOKENS + 1} `
        + `(marker price ${PRUNE_MARKER_TOKENS} plus 1), got ${pruneTokens}`,
    )
  }
  const pruneHeadRatio = optionalRatio(raw.pruneHeadRatio, 'pruneHeadRatio', false) ?? DEFAULT_PRUNE_HEAD_RATIO
  const auto = raw.auto
  if (auto !== undefined && typeof auto !== 'boolean') invalid('auto must be a boolean when present')
  let modelPolicies: readonly ResolvedModelPolicy[] = Object.freeze([])
  if (raw.modelPolicies !== undefined) {
    if (!Array.isArray(raw.modelPolicies)) invalid('modelPolicies must be an array')
    const seen = new Set<string>()
    modelPolicies = Object.freeze(raw.modelPolicies.map((entry: unknown, index: number) => {
      const policy = normalizeModelPolicy(entry, index)
      const key = `${policy.provider}\u0000${policy.model}`
      if (seen.has(key)) invalid(`modelPolicies contains duplicate provider/model "${policy.provider}/${policy.model}"`)
      seen.add(key)
      return policy
    }))
  }
  return Object.freeze({
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(historyBudgetTokens === undefined ? {} : { historyBudgetTokens }),
    thresholdRatio,
    headroomTokens,
    ...(retainTokens === undefined ? {} : { retainTokens }),
    retainRatio,
    pruneTokens,
    pruneHeadRatio,
    summary: normalizeSummary(raw.summary),
    auto: auto ?? true,
    modelPolicies,
  })
}

/**
 * 取一条精确匹配的模型覆盖并合并到全局策略。
 *
 * 合并规则：覆盖里写了的字段替换全局值；`retainTokens` 与 `retainRatio` 在
 * 合并后仍保持互斥——覆盖给固定量时清掉比例，给比例时清掉固定量。
 * @param policy - 全局策略。
 * @param route - 当步路由。
 * @returns 该路由生效的策略；没有覆盖时返回原对象。
 */
export function effectivePolicy(
  policy: ResolvedCompactionPolicy,
  route: ModelRoute,
): ResolvedCompactionPolicy {
  const override = policy.modelPolicies.find(
    (candidate) => candidate.provider === route.provider && candidate.model === route.model,
  )
  if (override === undefined) return policy
  const retainTokens = override.retainTokens ?? (override.retainRatio === undefined ? policy.retainTokens : undefined)
  const retainRatio = override.retainTokens !== undefined
    ? policy.retainRatio
    : override.retainRatio ?? policy.retainRatio
  const merged = {
    ...policy,
    ...(override.contextWindow === undefined ? {} : { contextWindow: override.contextWindow }),
    ...(override.historyBudgetTokens === undefined ? {} : { historyBudgetTokens: override.historyBudgetTokens }),
    ...(override.thresholdRatio === undefined ? {} : { thresholdRatio: override.thresholdRatio }),
    ...(override.headroomTokens === undefined ? {} : { headroomTokens: override.headroomTokens }),
    ...(retainTokens === undefined ? {} : { retainTokens }),
    retainRatio,
    ...(override.pruneTokens === undefined ? {} : { pruneTokens: override.pruneTokens }),
  }
  // 覆盖给比例时必须清掉全局的固定保留量，否则两个来源会同时存在。
  if (retainTokens === undefined) delete (merged as { retainTokens?: number }).retainTokens
  return Object.freeze(merged)
}

/**
 * 判断摘要路由是否就是当步路由。
 * @param summary - 生效的摘要配置。
 * @param route - 当步路由。
 * @returns 未配置摘要路由，或 provider/model 与当步完全相同时为 true。
 */
export function isSameRoute(summary: ResolvedSummaryConfig, route: ModelRoute): boolean {
  if (summary.provider === undefined && summary.model === undefined) return true
  return summary.provider === route.provider && summary.model === route.model
}
