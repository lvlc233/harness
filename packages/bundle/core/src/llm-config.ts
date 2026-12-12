/**
 * `<home>/llm.json` 的加载与结构校验。
 *
 * 配置形状只有一个：顶层可选 `default`（部署默认模型），每个 provider 一条记录，
 * 失败策略写在它自己的 `policy` 里（`retry` / `fallback` / `limits`）。没有顶层
 * 策略开关：顶层出现 `limits` 或 `fallback` 时按未知键 warning 并忽略。策略挂在
 * provider 下，`configure()` 换配置时它随之一并生效。
 *
 * 配置文件坏掉时只收集 warning、不抛错：harness 仍要能启动，用户才能从
 * `Harness.llmWarnings` 看到哪一行写错了。warning 一律以文件名 `llm.json`
 * 开头，后接字段路径，例如 `llm.json: providers.openai.baseURL ...`。
 *
 * 校验只到结构层：字段类型、取值范围与非空字符串。端点、密钥环境变量名、
 * 额外请求头、生成参数默认值与策略写错就丢掉该字段并留一条 warning，不猜默认值。
 * 策略里的 `fallback` 只校验形状；目标 provider 是否已挂载由装配阶段判定。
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

/**
 * 端点实例可选的协议实现。
 *
 * 一条 provider 记录声明了 `protocol`，它就是一个**端点实例**：条目名是端点身份，
 * 用该协议的适配器挂载，默认 baseURL 与密钥环境变量名都不再从内置预设继承。
 * 没有声明时，条目名必须是内置预设 id。
 */
const PROTOCOLS = new Set(['openai', 'anthropic'])

/** provider 配置里认识的字段。 */
const PROVIDER_KEYS = new Set([
  'protocol',
  'label',
  'baseURL',
  'apiKey',
  'apiKeyEnv',
  'headers',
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

/** 一个端点实例用哪种协议实现。 */
export type LlmProviderProtocol = 'openai' | 'anthropic'

/**
 * 一条 provider 记录对「自己是端点实例」的声明。
 *
 * 只有声明了 `protocol` 的条目才有它；`label` 是给用户看的端点名，省略时用条目名。
 */
export interface LlmEndpointDeclaration {
  /** 用哪套协议实现挂载。 */
  readonly protocol: LlmProviderProtocol
  /** 展示名。 */
  readonly label: string
}

/** 部署默认模型：`llm.json` 顶层 `default` 的已校验值。 */
export interface LlmDeploymentDefault {
  /** provider id；必须是调用方给出的已知 provider。 */
  readonly provider: string
  /** 模型 id；非空字符串。 */
  readonly model: string
}

/**
 * 判定者使用的模型：`llm.json` 顶层 `judge` 的已校验值。
 *
 * 形状与部署默认模型相同：provider 加 model。没写时判定复用会话当前模型；
 * 写了就用这条路由判，与会话主模型无关。
 */
export interface LlmJudgeRoute {
  /** provider id；必须是调用方给出的已知 provider。 */
  readonly provider: string
  /** 模型 id；非空字符串。 */
  readonly model: string
}

/** `loadProviderConfig()` 的结果。 */
export interface LoadedProviderConfig {
  /** 按 provider id 索引的配置；文件里没出现的 provider 不在这里。 */
  readonly providers: Readonly<Record<string, LlmProviderConfig>>
  /** 声明了 `protocol` 的端点实例；装配阶段据此挂载。没有这类条目时为空对象。 */
  readonly endpoints: Readonly<Record<string, LlmEndpointDeclaration>>
  /** 顶层 `default`：入口没有显式 route 时的部署默认模型；没写或写坏时不出现。 */
  readonly default?: LlmDeploymentDefault
  /** 顶层 `judge`：判定者专用的模型路由；没写或写坏时不出现。 */
  readonly judge?: LlmJudgeRoute
  /** 解析过程中的诊断；每条都带文件名与字段路径。 */
  readonly warnings: readonly string[]
}

/** `loadProviderConfig()` 的选项。 */
export interface LoadProviderConfigOptions {
  /**
   * 当前部署已挂载（或即将挂载）的 provider id。
   *
   * 给出时 `default.provider` 必须命中，否则丢掉整个 `default` 并记一条 warning；
   * 省略表示只做结构校验——保存链路要原样保留文件里手写的条目，不能因为当前
   * registry 不认识它就把文件内容丢掉。
   */
  readonly knownProviders?: Iterable<string>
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
 * 校验 `headers`：名字与值都必须是非空字符串。
 *
 * 整段不是对象时丢掉这个字段；单条写坏只丢那一条并留 warning，其余头照常
 * 生效。一条都没剩下时返回 undefined，provider 配置里也就不带 `headers`。
 * @param raw - 待校验的原始值。
 * @param path - 字段路径，用于 warning。
 * @param state - warning 收集器。
 * @returns 生效的请求头；没有可用条目时为 undefined。
 */
function parseHeaders(
  raw: unknown,
  path: string,
  state: ParseState,
): Readonly<Record<string, string>> | undefined {
  if (!isRecord(raw)) {
    warnAt(state, path, 'must be an object')
    return undefined
  }
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(raw)) {
    if (name.trim() === '') {
      warnAt(state, path, 'contains an empty header name and was ignored')
      continue
    }
    if (!isNonEmptyString(value)) {
      warnAt(state, `${path}.${name}`, 'must be a non-empty string')
      continue
    }
    headers[name] = value
  }
  return Object.keys(headers).length === 0 ? undefined : Object.freeze(headers)
}

/** 一条 provider 记录的解析结果：配置面，外加「它是端点实例」时的声明。 */
interface ParsedProviderEntry {
  /** 要交给 `configure()` 的那部分。 */
  readonly config: LlmProviderConfig
  /** 声明了 `protocol` 且协议可用时才有。 */
  readonly endpoint?: LlmEndpointDeclaration
}

/**
 * 校验一个 provider 的配置对象。
 *
 * 未知字段与非法字段值只丢该字段。三个生成参数默认值（`reasoningEffort` /
 * `maxTokens` / `temperature`）写坏时同样只丢该字段：解析阶段不知道模型目录，
 * 力度是否可用留给 `prepareCall()` 在调用时对适配器返回的模型能力校验。
 * `headers` 整段不是对象时丢这个字段，单条写坏只丢那一条。
 * @param id - provider id，用于 warning 路径。
 * @param raw - 待校验的原始值。
 * @param state - warning 收集器。
 * @returns 通过校验的 provider 配置；空对象表示没有可应用的覆盖。
 */
function parseProvider(id: string, raw: Record<string, unknown>, state: ParseState): ParsedProviderEntry {
  const path = `providers.${id}`
  for (const key of Object.keys(raw)) {
    if (!PROVIDER_KEYS.has(key)) warnAt(state, `${path}.${key}`, 'is an unknown field and was ignored')
  }
  // 协议写坏时这条记录不成为端点：没有协议就没有适配器可挂，留下来只会让
  // 装配阶段报一个更远的「unknown provider」。
  let protocol: LlmProviderProtocol | undefined
  if (raw.protocol !== undefined) {
    if (typeof raw.protocol === 'string' && PROTOCOLS.has(raw.protocol)) {
      protocol = raw.protocol as LlmProviderProtocol
    } else {
      warnAt(state, `${path}.protocol`, 'must be "openai" or "anthropic"')
    }
  }
  let label: string | undefined
  if (raw.label !== undefined) {
    if (isNonEmptyString(raw.label)) label = raw.label
    else warnAt(state, `${path}.label`, 'must be a non-empty string')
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
    return Object.freeze({ config: Object.freeze({}) })
  }
  const headers = raw.headers === undefined
    ? undefined
    : parseHeaders(raw.headers, `${path}.headers`, state)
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
    config: Object.freeze({
      ...(baseURL === undefined ? {} : { baseURL }),
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
      ...(headers === undefined ? {} : { headers }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(policy === undefined ? {} : { policy }),
    }),
    ...(protocol === undefined ? {} : { endpoint: Object.freeze({ protocol, label: label ?? id }) }),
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
 * 校验一条 `{ provider, model }` 路由。
 *
 * 形状是两个非空字符串；未知字段只丢该字段。给了 `knownProviders` 时 provider
 * 必须命中，否则整条路由丢弃并留 warning——一个当前部署没有挂载的 provider
 * 不能成为 route。
 * @param raw - 待校验的原始值。
 * @param path - 该字段在文件里的路径，用于 warning 文案。
 * @param state - warning 收集器。
 * @param known - 已知 provider id；undefined 表示调用方只做结构校验。
 * @returns 通过校验的路由；写坏时为 undefined。
 */
function parseRoute(
  raw: unknown,
  path: string,
  state: ParseState,
  known: ReadonlySet<string> | undefined,
): LlmDeploymentDefault | undefined {
  if (!isRecord(raw)) {
    warnAt(state, path, 'must be an object')
    return undefined
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'provider' && key !== 'model') {
      warnAt(state, `${path}.${key}`, 'is an unknown field and was ignored')
    }
  }
  if (!isNonEmptyString(raw.provider)) {
    warnAt(state, `${path}.provider`, 'must be a non-empty string')
    return undefined
  }
  if (known !== undefined && !known.has(raw.provider)) {
    warnAt(state, `${path}.provider`, `"${raw.provider}" is not a mounted provider and was ignored`)
    return undefined
  }
  if (!isNonEmptyString(raw.model)) {
    warnAt(state, `${path}.model`, 'must be a non-empty string')
    return undefined
  }
  return Object.freeze({ provider: raw.provider, model: raw.model })
}

/**
 * 校验顶层 `default`（部署默认模型）。
 * @param raw - 待校验的原始值。
 * @param state - warning 收集器。
 * @param known - 已知 provider id；undefined 表示调用方只做结构校验。
 * @returns 通过校验的默认模型；写坏时为 undefined。
 */
function parseDefault(
  raw: unknown,
  state: ParseState,
  known: ReadonlySet<string> | undefined,
): LlmDeploymentDefault | undefined {
  return parseRoute(raw, 'default', state, known)
}

/**
 * 冻结并返回加载结果。
 * @param providers - 已解析的 provider 配置。
 * @param endpoints - 声明了 protocol 的端点实例。
 * @param warnings - 已收集的 warning。
 * @param dflt - 已解析的部署默认模型；没写时为 undefined。
 * @param judge - 已解析的判定者路由；没写时为 undefined。
 * @returns 冻结后的结果。
 */
function result(
  providers: Record<string, LlmProviderConfig>,
  endpoints: Record<string, LlmEndpointDeclaration>,
  warnings: readonly string[],
  dflt?: LlmDeploymentDefault,
  judge?: LlmJudgeRoute,
): LoadedProviderConfig {
  return Object.freeze({
    providers: Object.freeze({ ...providers }),
    endpoints: Object.freeze({ ...endpoints }),
    ...(dflt === undefined ? {} : { default: dflt }),
    ...(judge === undefined ? {} : { judge }),
    warnings: Object.freeze([...warnings]),
  })
}

/**
 * 读取并校验 `<home>/llm.json`。
 *
 * 文件不存在时返回空配置、无 warning；JSON 语法错误或顶层不是对象时返回
 * 空配置并记一条 warning，不抛错。顶层合法但个别字段写错时，保留能用的
 * 部分并为每个问题记一条 warning。`default` 与 provider 条目各自独立：一边
 * 写坏只丢那一边。
 * @param home - harness home；`llm.json` 就在它下面。
 * @param options - 已知 provider id；省略时 `default.provider` 只做结构校验。
 * @returns provider 配置、部署默认模型与诊断。
 */
export async function loadProviderConfig(
  home: string,
  options: LoadProviderConfigOptions = {},
): Promise<LoadedProviderConfig> {
  const known = options.knownProviders === undefined ? undefined : new Set(options.knownProviders)
  const file = join(home, CONFIG_FILE)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (isNotFound(error)) return result({}, {}, [])
    return result({}, {}, [
      `${CONFIG_FILE}: cannot read ${file}: ${describeError(error)}`,
    ])
  }
  let parsed: unknown
  try {
    // Windows 编辑器可能写入 BOM；JSON.parse 不接受它，先剥掉。
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    return result({}, {}, [
      `${CONFIG_FILE}: invalid JSON: ${describeError(error)}`,
    ])
  }
  if (!isRecord(parsed)) {
    return result({}, {}, [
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
    if (key !== 'schemaVersion' && key !== 'providers' && key !== 'default' && key !== 'judge') {
      warnAt(state, key, 'is an unknown top-level key and was ignored')
    }
  }
  const providers: Record<string, LlmProviderConfig> = {}
  const endpoints: Record<string, LlmEndpointDeclaration> = {}
  if (parsed.providers !== undefined) {
    if (!isRecord(parsed.providers)) {
      warnAt(state, 'providers', 'must be an object')
    } else {
      for (const [id, raw] of Object.entries(parsed.providers)) {
        if (!isNonEmptyString(id)) {
          warnAt(state, 'providers', 'contains an empty provider id')
          continue
        }
        if (!isRecord(raw)) {
          warnAt(state, `providers.${id}`, 'must be an object')
          continue
        }
        const entry = parseProvider(id, raw, state)
        providers[id] = entry.config
        if (entry.endpoint !== undefined) endpoints[id] = entry.endpoint
      }
    }
  }
  // 声明了 protocol 的条目自己就是端点，装配阶段会挂上它：`default.provider` 指向
  // 这类条目时不必等调用方先把 id 报进来。
  const reachable = known === undefined
    ? undefined
    : new Set([...known, ...Object.keys(endpoints)])
  const dflt = parsed.default === undefined ? undefined : parseDefault(parsed.default, state, reachable)
  const judge = parsed.judge === undefined ? undefined : parseRoute(parsed.judge, 'judge', state, reachable)
  return result(providers, endpoints, state.warnings, dflt, judge)
}
