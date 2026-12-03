/**
 * `<home>/llm.json` 的加载与结构校验。
 *
 * 配置文件坏掉时只收集 warning、不抛错：harness 仍要能启动，用户才能从
 * `Harness.llmWarnings` 看到哪一行写错了。warning 一律以文件名 `llm.json`
 * 开头，后接字段路径，例如 `llm.json: providers.openai.models[0].id ...`。
 *
 * 校验只到结构层：字段类型、正整数、枚举取值与重复 id。模型、窗口、力度
 * 这些数值不猜默认值，写错就丢掉对应条目并留一条 warning。
 *
 * @module @new-harness/bundle-core/llm-config
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  LlmInputModality,
  LlmModelInfo,
  LlmProviderConfig,
  LlmReasoningEffort,
  LlmSystemPromptUpdate,
} from '@new-harness/llm'

/** 配置文件名；相对 harness home。 */
const CONFIG_FILE = 'llm.json'

/** 当前支持的配置形状版本。 */
const SCHEMA_VERSION = 1

/** provider 配置里认识的字段。 */
const PROVIDER_KEYS = new Set([
  'baseURL',
  'apiKeyEnv',
  'models',
  'reasoningEffort',
  'maxTokens',
  'temperature',
])

/** 模型条目里认识的字段。 */
const MODEL_KEYS = new Set([
  'id',
  'label',
  'contextWindow',
  'maxOutputTokens',
  'reasoningEfforts',
  'inputModalities',
  'systemPromptUpdate',
])

/** 推理力度条目里认识的字段。 */
const EFFORT_KEYS = new Set(['id', 'label'])

/** 全局限流配置里认识的字段。 */
const LIMIT_KEYS = new Set(['concurrency', 'requestsPerMinute'])

/** 一条 fallback 声明里认识的字段。 */
const FALLBACK_KEYS = new Set(['provider', 'to', 'model'])

/** 没有 fallback 声明时共享的空数组。 */
const NO_FALLBACK: readonly ProviderFallback[] = Object.freeze([])

/** `<home>/llm.json` 的全局限流配置。 */
export interface ProviderLimits {
  /** 同时进行中的调用上限；正整数才生效。 */
  readonly concurrency?: number
  /** 每分钟允许开始的调用数上限；正整数才生效。 */
  readonly requestsPerMinute?: number
}

/** `<home>/llm.json` 里的一条 fallback 声明。 */
export interface ProviderFallback {
  /** 主 provider id；必须是已挂载的 provider。 */
  readonly provider: string
  /** 首事件前失败后切到的 provider id；必须已挂载且不同于 `provider`。 */
  readonly to: string
  /** 切换后的模型名；省略时沿用请求里的模型名。 */
  readonly model?: string
}

/** `loadProviderConfig()` 的结果。 */
export interface LoadedProviderConfig {
  /** 按 provider id 索引的配置；文件里没出现的 provider 不在这里。 */
  readonly providers: Readonly<Record<string, LlmProviderConfig>>
  /** 全局限流配置；没有配置时为 undefined。 */
  readonly limits?: ProviderLimits
  /** fallback 声明，按文件顺序；没有配置时是空数组。 */
  readonly fallback: readonly ProviderFallback[]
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
 * @param path - 字段路径，例如 `providers.openai.models[0]`。
 * @param message - 问题说明。
 */
function warnAt(state: ParseState, path: string, message: string): void {
  state.warnings.push(`${CONFIG_FILE}: ${path} ${message}`)
}

/**
 * 校验一个模型条目。
 *
 * 缺失 `id`、数值非正、力度 id 重复、模态非法时整条丢弃；未知字段只忽略
 * 该字段并留 warning，`label` 写坏也只丢 `label`。
 * @param providerId - 所在 provider 的 id，用于 warning 路径。
 * @param index - 该条目在 `models` 数组里的下标。
 * @param raw - 待校验的原始值。
 * @param state - warning 收集器。
 * @returns 合法的模型元数据；整条必须丢弃时为 undefined。
 */
function parseModel(
  providerId: string,
  index: number,
  raw: unknown,
  state: ParseState,
): LlmModelInfo | undefined {
  const path = `providers.${providerId}.models[${index}]`
  if (!isRecord(raw)) {
    warnAt(state, path, 'must be a model object')
    return undefined
  }
  for (const key of Object.keys(raw)) {
    if (!MODEL_KEYS.has(key)) warnAt(state, `${path}.${key}`, 'is an unknown field and was ignored')
  }
  if (!isNonEmptyString(raw.id)) {
    warnAt(state, `${path}.id`, 'must be a non-empty string')
    return undefined
  }
  let label: string | undefined
  if (raw.label !== undefined) {
    if (isNonEmptyString(raw.label)) label = raw.label
    else warnAt(state, `${path}.label`, 'must be a non-empty string')
  }
  let contextWindow: number | undefined
  if (raw.contextWindow !== undefined) {
    if (typeof raw.contextWindow !== 'number' || !Number.isInteger(raw.contextWindow) || raw.contextWindow <= 0) {
      warnAt(state, `${path}.contextWindow`, 'must be a positive integer')
      return undefined
    }
    contextWindow = raw.contextWindow
  }
  let maxOutputTokens: number | undefined
  if (raw.maxOutputTokens !== undefined) {
    if (typeof raw.maxOutputTokens !== 'number' || !Number.isInteger(raw.maxOutputTokens) || raw.maxOutputTokens <= 0) {
      warnAt(state, `${path}.maxOutputTokens`, 'must be a positive integer')
      return undefined
    }
    maxOutputTokens = raw.maxOutputTokens
  }
  let reasoningEfforts: readonly LlmReasoningEffort[] | undefined
  if (raw.reasoningEfforts !== undefined) {
    if (!Array.isArray(raw.reasoningEfforts)) {
      warnAt(state, `${path}.reasoningEfforts`, 'must be an array')
      return undefined
    }
    const efforts: LlmReasoningEffort[] = []
    const seen = new Set<string>()
    for (const [effortIndex, effort] of raw.reasoningEfforts.entries()) {
      const effortPath = `${path}.reasoningEfforts[${effortIndex}]`
      if (!isRecord(effort)) {
        warnAt(state, effortPath, 'must be a reasoning effort object')
        return undefined
      }
      for (const key of Object.keys(effort)) {
        if (!EFFORT_KEYS.has(key)) {
          warnAt(state, `${effortPath}.${key}`, 'is an unknown field and was ignored')
        }
      }
      if (!isNonEmptyString(effort.id)) {
        warnAt(state, `${effortPath}.id`, 'must be a non-empty string')
        return undefined
      }
      if (seen.has(effort.id)) {
        warnAt(state, `${effortPath}.id`, `"${effort.id}" is duplicated`)
        return undefined
      }
      seen.add(effort.id)
      let effortLabel: string | undefined
      if (effort.label !== undefined) {
        if (isNonEmptyString(effort.label)) effortLabel = effort.label
        else warnAt(state, `${effortPath}.label`, 'must be a non-empty string')
      }
      efforts.push(Object.freeze({
        id: effort.id,
        ...(effortLabel === undefined ? {} : { label: effortLabel }),
      }))
    }
    reasoningEfforts = Object.freeze(efforts)
  }
  let inputModalities: readonly LlmInputModality[] | undefined
  if (raw.inputModalities !== undefined) {
    if (!Array.isArray(raw.inputModalities)) {
      warnAt(state, `${path}.inputModalities`, 'must be an array')
      return undefined
    }
    const modalities: LlmInputModality[] = []
    for (const [modalityIndex, modality] of raw.inputModalities.entries()) {
      if (modality !== 'text' && modality !== 'image') {
        warnAt(state, `${path}.inputModalities[${modalityIndex}]`, 'may only be "text" or "image"')
        return undefined
      }
      modalities.push(modality)
    }
    inputModalities = Object.freeze(modalities)
  }
  let systemPromptUpdate: LlmSystemPromptUpdate | undefined
  if (raw.systemPromptUpdate !== undefined) {
    if (raw.systemPromptUpdate !== 'in-history' && raw.systemPromptUpdate !== 'leading') {
      warnAt(state, `${path}.systemPromptUpdate`, 'must be "in-history" or "leading"')
      return undefined
    }
    systemPromptUpdate = raw.systemPromptUpdate
  }
  return Object.freeze({
    id: raw.id,
    ...(label === undefined ? {} : { label }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
    ...(inputModalities === undefined ? {} : { inputModalities }),
    ...(systemPromptUpdate === undefined ? {} : { systemPromptUpdate }),
  })
}

/**
 * 校验一个 provider 的配置对象。
 *
 * 未知字段与非法字段值只丢该字段；模型条目由 {@link parseModel} 逐条过滤。
 * 三个生成参数默认值（`reasoningEffort` / `maxTokens` / `temperature`）写坏
 * 时同样只丢该字段：解析阶段不知道模型目录，力度是否可用留给
 * `prepareCall()` 在调用时对模型校验。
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
  let models: readonly LlmModelInfo[] | undefined
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models)) {
      warnAt(state, `${path}.models`, 'must be an array')
    } else {
      const parsed: LlmModelInfo[] = []
      for (const [index, model] of raw.models.entries()) {
        const valid = parseModel(id, index, model, state)
        if (valid !== undefined) parsed.push(valid)
      }
      models = Object.freeze(parsed)
    }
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
  return Object.freeze({
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(models === undefined ? {} : { models }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(temperature === undefined ? {} : { temperature }),
  })
}

/**
 * 解析一个正整数限制值。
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
 * 校验 `limits` 段。
 *
 * 未知字段与非法值只丢该字段并留 warning；两档限制都没有可应用的值时返回
 * undefined，调用方据此保持「缺省不包装」。
 * @param raw - 待校验的原始值。
 * @param state - warning 收集器。
 * @returns 生效的限流配置；没有生效字段时为 undefined。
 */
function parseLimits(raw: unknown, state: ParseState): ProviderLimits | undefined {
  if (!isRecord(raw)) {
    warnAt(state, 'limits', 'must be an object')
    return undefined
  }
  for (const key of Object.keys(raw)) {
    if (!LIMIT_KEYS.has(key)) warnAt(state, `limits.${key}`, 'is an unknown field and was ignored')
  }
  const concurrency = parsePositiveLimit(raw.concurrency, 'limits.concurrency', state)
  const requestsPerMinute = parsePositiveLimit(raw.requestsPerMinute, 'limits.requestsPerMinute', state)
  if (concurrency === undefined && requestsPerMinute === undefined) return undefined
  return Object.freeze({
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(requestsPerMinute === undefined ? {} : { requestsPerMinute }),
  })
}

/**
 * 校验 `fallback` 段。
 *
 * 每条声明必须是带非空 `provider` 与 `to` 的对象；缺字段或写坏的整条丢弃并
 * 留 warning，其余照常保留。未知字段只丢该字段。
 * @param raw - 待校验的原始值。
 * @param state - warning 收集器。
 * @returns 通过校验的 fallback 声明，按文件顺序；没有时是空数组。
 */
function parseFallback(raw: unknown, state: ParseState): readonly ProviderFallback[] {
  if (!Array.isArray(raw)) {
    warnAt(state, 'fallback', 'must be an array')
    return NO_FALLBACK
  }
  const entries: ProviderFallback[] = []
  for (const [index, entry] of raw.entries()) {
    const path = `fallback[${index}]`
    if (!isRecord(entry)) {
      warnAt(state, path, 'must be an object')
      continue
    }
    for (const key of Object.keys(entry)) {
      if (!FALLBACK_KEYS.has(key)) {
        warnAt(state, `${path}.${key}`, 'is an unknown field and was ignored')
      }
    }
    if (!isNonEmptyString(entry.provider)) {
      warnAt(state, `${path}.provider`, 'must be a non-empty string')
      continue
    }
    if (!isNonEmptyString(entry.to)) {
      warnAt(state, `${path}.to`, 'must be a non-empty string')
      continue
    }
    let model: string | undefined
    if (entry.model !== undefined) {
      if (isNonEmptyString(entry.model)) model = entry.model
      else {
        warnAt(state, `${path}.model`, 'must be a non-empty string')
        continue
      }
    }
    entries.push(Object.freeze({
      provider: entry.provider,
      to: entry.to,
      ...(model === undefined ? {} : { model }),
    }))
  }
  return Object.freeze(entries)
}

/**
 * 冻结并返回加载结果。
 * @param providers - 已解析的 provider 配置。
 * @param limits - 已解析的限流配置；没有时为 undefined。
 * @param fallback - 已解析的 fallback 声明。
 * @param warnings - 已收集的 warning。
 * @returns 冻结后的结果。
 */
function result(
  providers: Record<string, LlmProviderConfig>,
  limits: ProviderLimits | undefined,
  fallback: readonly ProviderFallback[],
  warnings: readonly string[],
): LoadedProviderConfig {
  return Object.freeze({
    providers: Object.freeze({ ...providers }),
    ...(limits === undefined ? {} : { limits }),
    fallback,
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
    if (isNotFound(error)) return result({}, undefined, NO_FALLBACK, [])
    return result({}, undefined, NO_FALLBACK, [
      `${CONFIG_FILE}: cannot read ${file}: ${describeError(error)}`,
    ])
  }
  let parsed: unknown
  try {
    // Windows 编辑器可能写入 BOM；JSON.parse 不接受它，先剥掉。
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    return result({}, undefined, NO_FALLBACK, [
      `${CONFIG_FILE}: invalid JSON: ${describeError(error)}`,
    ])
  }
  if (!isRecord(parsed)) {
    return result({}, undefined, NO_FALLBACK, [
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
    if (key !== 'schemaVersion' && key !== 'providers' && key !== 'limits' && key !== 'fallback') {
      warnAt(state, key, 'is an unknown top-level key and was ignored')
    }
  }
  const limits = parsed.limits === undefined ? undefined : parseLimits(parsed.limits, state)
  const fallback = parsed.fallback === undefined ? NO_FALLBACK : parseFallback(parsed.fallback, state)
  if (parsed.providers === undefined) return result({}, limits, fallback, state.warnings)
  if (!isRecord(parsed.providers)) {
    warnAt(state, 'providers', 'must be an object')
    return result({}, limits, fallback, state.warnings)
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
  return result(providers, limits, fallback, state.warnings)
}
