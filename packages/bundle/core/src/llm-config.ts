/**
 * `<home>/llm.json` 的加载与结构校验。
 *
 * 配置形状只有一个：每个 provider 一条记录，失败策略写在它自己的 `policy` 里
 * （`retry` / `fallback` / `limits`）。没有顶层策略开关：顶层出现 `limits` 或
 * `fallback` 时按未知键 warning 并忽略。策略挂在 provider 下，`configure()` 换
 * 配置时它随之一并生效。
 *
 * 配置文件坏掉时只收集 warning、不抛错：harness 仍要能启动，用户才能从
 * `Harness.llmWarnings` 看到哪一行写错了。warning 一律以文件名 `llm.json`
 * 开头，后接字段路径，例如 `llm.json: providers.openai.baseURL ...`。
 *
 * 校验只到结构层：字段类型、取值范围与非空字符串。端点、密钥环境变量名、
 * 生成参数默认值与策略写错就丢掉该字段并留一条 warning，不猜默认值。策略里的
 * `fallback` 只校验形状；目标 provider 是否已挂载由装配阶段判定。
 *
 * provider 条目只承载配置，不声明模型目录：目录的唯一来源是
 * `ctx.llm.refreshModels()` 向端点发现后写入的缓存。
 *
 * @module @new-harness/bundle-core/llm-config
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  LlmFallbackTarget,
  LlmLimitPolicy,
  LlmProviderConfig,
  LlmProviderPolicy,
  LlmRetryPolicy,
} from '@new-harness/llm'

/** 配置文件名；相对 harness home。 */
const CONFIG_FILE = 'llm.json'

/** 当前支持的配置形状版本。 */
const SCHEMA_VERSION = 1

/** provider 配置里认识的字段。 */
const PROVIDER_KEYS = new Set([
  'baseURL',
  'apiKey',
  'apiKeyEnv',
  'reasoningEffort',
  'maxTokens',
  'temperature',
  'policy',
])

/** 一条 provider 策略里认识的字段。 */
const POLICY_KEYS = new Set(['retry', 'fallback', 'limits'])

/** 一条重试策略里认识的字段。 */
const RETRY_KEYS = new Set(['attempts', 'baseDelayMs', 'maxDelayMs'])

/** 一条 fallback 目标里认识的字段。 */
const FALLBACK_KEYS = new Set(['provider', 'model'])

/** 一条限流策略里认识的字段。 */
const LIMIT_KEYS = new Set(['concurrency', 'requestsPerMinute'])

/** `loadProviderConfig()` 的结果。 */
export interface LoadedProviderConfig {
  /** 按 provider id 索引的配置；文件里没出现的 provider 不在这里。 */
  readonly providers: Readonly<Record<string, LlmProviderConfig>>
  /** 解析过程中的诊断；每条都带文件名与字段路径。 */
  readonly warnings: readonly string[]
}

/** 解析过程中累积 warning 的状态。 */
interface ParseState {
  /** 已收集的 warning，按发现顺序。 */
  readonly warnings: string[]
}

/**
 * 判断值是否为非数组的普通对象。
 * @param value - 待判断的值。
 * @returns 是普通对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 判断值是否为非空字符串。
 * @param value - 待判断的值。
 * @returns 去掉首尾空白后仍非空时为 true。
 */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 判断值是否为非负整数。
 * @param value - 待判断的值。
 * @returns 是大于等于 0 的整数时为 true。
 */
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * 把任意错误压成一行可读文本。
 * @param error - 捕获到的错误。
 * @returns 错误消息或字符串化结果。
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把配置值压成 warning 里可读的短文本。
 * @param value - 配置值。
 * @returns JSON 文本或 `String()` 结果。
 */
function describeValue(value: unknown): string {
  if (value === undefined) return 'undefined'
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * 判断读取错误是否表示文件不存在。
 * @param error - 捕获到的错误。
 * @returns `ENOENT` 时为 true。
 */
function isNotFound(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT'
}

/**
 * 追加一条带文件名与字段路径的 warning。
 * @param state - warning 收集器。
 * @param path - 字段路径，例如 `providers.openai.baseURL`。
 * @param message - 问题说明。
 */
function warnAt(state: ParseState, path: string, message: string): void {
  state.warnings.push(`${CONFIG_FILE}: ${path} ${message}`)
}

/**
 * 校验一个 provider 的配置对象。
 *
 * 未知字段与非法字段值只丢该字段。三个生成参数默认值（`reasoningEffort` /
 * `maxTokens` / `temperature`）写坏时同样只丢该字段：解析阶段不知道模型目录，
 * 力度是否可用留给 `prepareCall()` 在调用时对适配器返回的模型能力校验。
 * @param id - provider id，用于 warning 路径。
 * @param raw - 待校验的原始值。
 * @param state - warning 收集器。
 * @returns 通过校验的 provider 配置；空对象表示没有可应用的覆盖。
 */
function parseProvider(id: string, raw: Record<string, unknown>, state: ParseState): LlmProviderConfig {
  const path = `providers.${id}`
  for (const key of Object.keys(raw)) {
    if (!PROVIDER_KEYS.has(key)) warnAt(state, `${path}.${key}`, 'is an unknown field and was ignored')
  }
  let baseURL: string | undefined
  if (raw.baseURL !== undefined) {
    if (!isNonEmptyString(raw.baseURL)) {
      warnAt(state, `${path}.baseURL`, 'must be a non-empty string')
    } else if (!/^https?:\/\//.test(raw.baseURL)) {
      warnAt(state, `${path}.baseURL`, 'must start with "http://" or "https://"')
    } else {
      baseURL = raw.baseURL
    }
  }
  let apiKeyEnv: string | undefined
  if (raw.apiKeyEnv !== undefined) {
    if (isNonEmptyString(raw.apiKeyEnv)) apiKeyEnv = raw.apiKeyEnv
    else warnAt(state, `${path}.apiKeyEnv`, 'must be a non-empty string')
  }
  let apiKey: string | undefined
  if (raw.apiKey !== undefined) {
    if (isNonEmptyString(raw.apiKey)) apiKey = raw.apiKey
    else warnAt(state, `${path}.apiKey`, 'must be a non-empty string')
  }
  // 凭据只有一个来源：同时写了 key 与环境变量名是自相矛盾的配置，整条 provider
  // 配置作废（不留半个），让写错的人从 warning 里看到，而不是挑一个悄悄用。
  if (apiKey !== undefined && apiKeyEnv !== undefined) {
    warnAt(state, path, 'must not set both apiKey and apiKeyEnv; the whole provider entry was ignored')
    return Object.freeze({})
  }
  let reasoningEffort: string | undefined
  if (raw.reasoningEffort !== undefined) {
    if (isNonEmptyString(raw.reasoningEffort)) reasoningEffort = raw.reasoningEffort
    else warnAt(state, `${path}.reasoningEffort`, 'must be a non-empty string')
  }
  let maxTokens: number | undefined
  if (raw.maxTokens !== undefined) {
    if (typeof raw.maxTokens !== 'number' || !Number.isInteger(raw.maxTokens) || raw.maxTokens <= 0) {
      warnAt(state, `${path}.maxTokens`, 'must be a positive integer')
    } else {
      maxTokens = raw.maxTokens
    }
  }
  let temperature: number | undefined
  if (raw.temperature !== undefined) {
    if (
      typeof raw.temperature !== 'number'
      || !Number.isFinite(raw.temperature)
      || raw.temperature < 0
      || raw.temperature > 2
    ) {
      warnAt(state, `${path}.temperature`, 'must be a number within [0,2]')
    } else {
      temperature = raw.temperature
    }
  }
  const policy = raw.policy === undefined ? undefined : parsePolicy(raw.policy, `${path}.policy`, state)
  return Object.freeze({
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(policy === undefined ? {} : { policy }),
  })
}

/**
 * 校验 `policy.retry`。
 *
 * `attempts` 是重试目标最多发起的尝试次数（含首次）。写 `0` 表示不重试，与
 * 省略 `retry` 等价：注册表随之只尝试一次。`baseDelayMs` / `maxDelayMs` 是
 * 非负整数，`maxDelayMs` 小于 `baseDelayMs` 时只丢 `maxDelayMs` 并留 warning。
 * @param raw - 待校验的原始值。
 * @param path - 字段路径，用于 warning。
 * @param state - warning 收集器。
 * @returns 生效的重试策略；没有可应用的值时为 undefined。
 */
function parseRetry(raw: unknown, path: string, state: ParseState): LlmRetryPolicy | undefined {
  if (!isRecord(raw)) {
    warnAt(state, path, 'must be an object')
    return undefined
  }
  for (const key of Object.keys(raw)) {
    if (!RETRY_KEYS.has(key)) warnAt(state, `${path}.${key}`, 'is an unknown field and was ignored')
  }
  if (!isNonNegativeInteger(raw.attempts)) {
    warnAt(state, `${path}.attempts`, 'must be a non-negative integer')
    return undefined
  }
  if (raw.attempts === 0) return undefined
  let baseDelayMs: number | undefined
  if (raw.baseDelayMs !== undefined) {
    if (!isNonNegativeInteger(raw.baseDelayMs)) {
      warnAt(state, `${path}.baseDelayMs`, 'must be a non-negative integer')
    } else {
      baseDelayMs = raw.baseDelayMs
    }
  }
  let maxDelayMs: number | undefined
  if (raw.maxDelayMs !== undefined) {
    if (!isNonNegativeInteger(raw.maxDelayMs)) {
      warnAt(state, `${path}.maxDelayMs`, 'must be a non-negative integer')
    } else {
      maxDelayMs = raw.maxDelayMs
    }
  }
  if (baseDelayMs !== undefined && maxDelayMs !== undefined && maxDelayMs < baseDelayMs) {
    warnAt(state, `${path}.maxDelayMs`, 'must be greater than or equal to baseDelayMs')
    maxDelayMs = undefined
  }
  return Object.freeze({
    attempts: raw.attempts,
    ...(baseDelayMs === undefined ? {} : { baseDelayMs }),
    ...(maxDelayMs === undefined ? {} : { maxDelayMs }),
  })
}

/**
 * 校验 `policy.fallback`。
 *
 * 每条目标必须是带非空 `provider` 的对象，`model` 可选且非空；缺字段或写坏的
 * 整条丢弃并留 warning。目标 provider 是否已挂载在装配阶段判定。
 * @param raw - 待校验的原始值。
 * @param path - 字段路径，用于 warning。
 * @param state - warning 收集器。
 * @returns 通过校验的目标，按文件顺序；没有可用目标时为 undefined。
 */
function parseFallback(
  raw: unknown,
  path: string,
  state: ParseState,
): readonly LlmFallbackTarget[] | undefined {
  if (!Array.isArray(raw)) {
    warnAt(state, path, 'must be an array')
    return undefined
  }
  const targets: LlmFallbackTarget[] = []
  for (const [index, entry] of raw.entries()) {
    const at = `${path}[${index}]`
    if (!isRecord(entry)) {
      warnAt(state, at, 'must be an object')
      continue
    }
    for (const key of Object.keys(entry)) {
      if (!FALLBACK_KEYS.has(key)) warnAt(state, `${at}.${key}`, 'is an unknown field and was ignored')
    }
    if (!isNonEmptyString(entry.provider)) {
      warnAt(state, `${at}.provider`, 'must be a non-empty string')
      continue
    }
    let model: string | undefined
    if (entry.model !== undefined) {
      if (isNonEmptyString(entry.model)) model = entry.model
      else {
        warnAt(state, `${at}.model`, 'must be a non-empty string')
        continue
      }
    }
    targets.push(Object.freeze({
      provider: entry.provider,
      ...(model === undefined ? {} : { model }),
    }))
  }
  return targets.length === 0 ? undefined : Object.freeze(targets)
}

/**
 * 解析一个限流上限。
 * @param value - 原始值。
 * @param path - 字段路径，用于 warning。
 * @param state - warning 收集器。
 * @returns 合法的正整数；缺失或非法时为 undefined。
 */
function parsePositiveLimit(value: unknown, path: string, state: ParseState): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    warnAt(state, path, 'must be a positive integer')
    return undefined
  }
  return value
}

/**
 * 校验 `policy.limits`。
 *
 * 未知字段与非法值只丢该字段并留 warning；两档上限都没有可应用的值时返回
 * undefined，调用方据此保持「不限流」。
 * @param raw - 待校验的原始值。
 * @param path - 字段路径，用于 warning。
 * @param state - warning 收集器。
 * @returns 生效的限流策略；没有生效字段时为 undefined。
 */
function parseLimits(raw: unknown, path: string, state: ParseState): LlmLimitPolicy | undefined {
  if (!isRecord(raw)) {
    warnAt(state, path, 'must be an object')
    return undefined
  }
  for (const key of Object.keys(raw)) {
    if (!LIMIT_KEYS.has(key)) warnAt(state, `${path}.${key}`, 'is an unknown field and was ignored')
  }
  const concurrency = parsePositiveLimit(raw.concurrency, `${path}.concurrency`, state)
  const requestsPerMinute = parsePositiveLimit(raw.requestsPerMinute, `${path}.requestsPerMinute`, state)
  if (concurrency === undefined && requestsPerMinute === undefined) return undefined
  return Object.freeze({
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(requestsPerMinute === undefined ? {} : { requestsPerMinute }),
  })
}

/**
 * 校验 `policy` 段。
 *
 * 未知字段只丢该字段；三个子策略都没有可应用的值时返回 undefined，provider
 * 配置里也就不带 `policy`。
 * @param raw - 待校验的原始值。
 * @param path - 字段路径，用于 warning。
 * @param state - warning 收集器。
 * @returns 生效的失败策略；没有可应用字段时为 undefined。
 */
function parsePolicy(raw: unknown, path: string, state: ParseState): LlmProviderPolicy | undefined {
  if (!isRecord(raw)) {
    warnAt(state, path, 'must be an object')
    return undefined
  }
  for (const key of Object.keys(raw)) {
    if (!POLICY_KEYS.has(key)) warnAt(state, `${path}.${key}`, 'is an unknown field and was ignored')
  }
  const retry = raw.retry === undefined ? undefined : parseRetry(raw.retry, `${path}.retry`, state)
  const fallback = raw.fallback === undefined ? undefined : parseFallback(raw.fallback, `${path}.fallback`, state)
  const limits = raw.limits === undefined ? undefined : parseLimits(raw.limits, `${path}.limits`, state)
  if (retry === undefined && fallback === undefined && limits === undefined) return undefined
  return Object.freeze({
    ...(retry === undefined ? {} : { retry }),
    ...(fallback === undefined ? {} : { fallback }),
    ...(limits === undefined ? {} : { limits }),
  })
}

/**
 * 冻结并返回加载结果。
 * @param providers - 已解析的 provider 配置。
 * @param warnings - 已收集的 warning。
 * @returns 冻结后的结果。
 */
function result(
  providers: Record<string, LlmProviderConfig>,
  warnings: readonly string[],
): LoadedProviderConfig {
  return Object.freeze({
    providers: Object.freeze({ ...providers }),
    warnings: Object.freeze([...warnings]),
  })
}

/**
 * 读取并校验 `<home>/llm.json`。
 *
 * 文件不存在时返回空配置、无 warning；JSON 语法错误或顶层不是对象时返回
 * 空配置并记一条 warning，不抛错。顶层合法但个别字段写错时，保留能用的
 * 部分并为每个问题记一条 warning。
 * @param home - harness home；`llm.json` 就在它下面。
 * @returns provider 配置与诊断。
 */
export async function loadProviderConfig(home: string): Promise<LoadedProviderConfig> {
  const file = join(home, CONFIG_FILE)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (isNotFound(error)) return result({}, [])
    return result({}, [
      `${CONFIG_FILE}: cannot read ${file}: ${describeError(error)}`,
    ])
  }
  let parsed: unknown
  try {
    // Windows 编辑器可能写入 BOM；JSON.parse 不接受它，先剥掉。
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    return result({}, [
      `${CONFIG_FILE}: invalid JSON: ${describeError(error)}`,
    ])
  }
  if (!isRecord(parsed)) {
    return result({}, [
      `${CONFIG_FILE}: top-level value must be an object`,
    ])
  }
  const state: ParseState = { warnings: [] }
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    state.warnings.push(
      `${CONFIG_FILE}: schemaVersion must be ${SCHEMA_VERSION} (got ${describeValue(parsed.schemaVersion)})`,
    )
  }
  for (const key of Object.keys(parsed)) {
    if (key !== 'schemaVersion' && key !== 'providers') {
      warnAt(state, key, 'is an unknown top-level key and was ignored')
    }
  }
  if (parsed.providers === undefined) return result({}, state.warnings)
  if (!isRecord(parsed.providers)) {
    warnAt(state, 'providers', 'must be an object')
    return result({}, state.warnings)
  }
  const providers: Record<string, LlmProviderConfig> = {}
  for (const [id, raw] of Object.entries(parsed.providers)) {
    if (!isNonEmptyString(id)) {
      warnAt(state, 'providers', 'contains an empty provider id')
      continue
    }
    if (!isRecord(raw)) {
      warnAt(state, `providers.${id}`, 'must be an object')
      continue
    }
    providers[id] = parseProvider(id, raw, state)
  }
  return result(providers, state.warnings)
}
