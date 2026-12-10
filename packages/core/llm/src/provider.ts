/**
 * provider 的注册记录与描述/配置规范化：工厂或构建器、静态描述、配置校验结果，
 * 以及冻结后的配置与策略。
 *
 * 这里不做端点发现（`catalog.ts`）、不持有限流配额（`policy.ts`），也不发请求。
 * 形状词汇在 `types.ts`。
 *
 * @module @new-harness/llm/provider
 */

import type {
  LlmModelProbe,
  LlmModelResolver,
  LlmProviderBuilder,
  LlmProviderConfig,
  LlmProviderDescriptor,
  LlmProviderPolicy,
  ProviderFactory,
  ProviderId,
} from './types.ts'
import type { ProviderCatalog } from './catalog.ts'
import type { AttemptGate } from './policy.ts'
import { isNonEmptyString } from './validate.ts'

/** 空的 provider 配置；冻结后共享，避免每次构建时新建对象。 */
export const EMPTY_CONFIG: LlmProviderConfig = Object.freeze({})

/** 规范化后的 provider 描述：只保留已声明的字段。 */
export interface ProviderDescriptor {
  /** provider 身份。 */
  readonly id: ProviderId
  /** 给用户看的名称。 */
  readonly label?: string
  /** 设置界面里的配置键。 */
  readonly settingsKey?: string
  /** 默认 baseURL。 */
  readonly defaultBaseURL?: string
  /** 可提供 baseURL 的环境变量名。 */
  readonly baseURLEnv?: readonly string[]
  /** 可提供 API key 的环境变量名。 */
  readonly apiKeyEnv?: readonly string[]
  /** 调用面：向适配器现场取精确模型能力；没有时省略。 */
  readonly resolveModel?: LlmModelResolver
  /** 描述里声明的端点探测；不支持发现时省略。 */
  readonly probeModels?: LlmModelProbe
}

/** 注册表里一条 provider 记录：工厂或构建器、静态描述、配置结果与发现缓存。 */
export interface ProviderRegistration {
  /** `register()` 路径的工厂；与 `builder` 恰有一个生效。 */
  factory?: ProviderFactory
  /** `mountProvider()` 路径的构建器。 */
  builder?: LlmProviderBuilder
  /** `mountProvider()` 提供的静态描述；`register()` 路径没有。 */
  descriptor?: ProviderDescriptor
  /** 当前生效的配置；未配置时是 {@link EMPTY_CONFIG}。 */
  config: LlmProviderConfig
  /** 配置校验失败的原因；有值时该 provider 不可用。 */
  configError?: string
  /** 端点发现缓存；`refreshModels()` 是唯一写入路径。 */
  catalog: ProviderCatalog
  /** 该 provider 的限流配额；跨调用共享，按 attempt 取用。 */
  readonly gate: AttemptGate
}

/** 复制并冻结一份策略；未声明的可选字段不出现。 */
function normalizePolicy(policy: LlmProviderPolicy | undefined): LlmProviderPolicy | undefined {
  if (policy === undefined) return undefined
  return Object.freeze({
    ...(policy.retry === undefined
      ? {}
      : {
        retry: Object.freeze({
          attempts: policy.retry.attempts,
          ...(policy.retry.baseDelayMs === undefined
            ? {}
            : { baseDelayMs: policy.retry.baseDelayMs }),
          ...(policy.retry.maxDelayMs === undefined
            ? {}
            : { maxDelayMs: policy.retry.maxDelayMs }),
        }),
      }),
    ...(policy.fallback === undefined
      ? {}
      : {
        fallback: Object.freeze(policy.fallback.map((target) => Object.freeze({
          provider: target.provider,
          ...(target.model === undefined ? {} : { model: target.model }),
        }))),
      }),
    ...(policy.limits === undefined
      ? {}
      : {
        limits: Object.freeze({
          ...(policy.limits.concurrency === undefined
            ? {}
            : { concurrency: policy.limits.concurrency }),
          ...(policy.limits.requestsPerMinute === undefined
            ? {}
            : { requestsPerMinute: policy.limits.requestsPerMinute }),
        }),
      }),
  })
}

/**
 * 复制并冻结一份配置；未声明的可选字段不出现。
 * @param config - 待规范化的配置；undefined 时返回共享的空配置。
 * @returns 冻结后的同形配置。
 */
export function normalizeConfig(config: LlmProviderConfig | undefined): LlmProviderConfig {
  if (config === undefined) return EMPTY_CONFIG
  const policy = normalizePolicy(config.policy)
  return Object.freeze({
    ...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
    ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
    ...(config.apiKeyEnv === undefined ? {} : { apiKeyEnv: config.apiKeyEnv }),
    ...(config.headers === undefined ? {} : { headers: Object.freeze({ ...config.headers }) }),
    ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
    ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
    ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
    ...(policy === undefined ? {} : { policy }),
  })
}

/**
 * 复制并冻结一份描述。
 * @param descriptor - 挂载时给出的静态描述。
 * @returns 冻结后的同形描述，只保留已声明的字段。
 */
export function normalizeDescriptor(descriptor: LlmProviderDescriptor): ProviderDescriptor {
  return Object.freeze({
    id: descriptor.id,
    ...(descriptor.label === undefined ? {} : { label: descriptor.label }),
    ...(descriptor.settingsKey === undefined ? {} : { settingsKey: descriptor.settingsKey }),
    ...(descriptor.defaultBaseURL === undefined
      ? {}
      : { defaultBaseURL: descriptor.defaultBaseURL }),
    ...(descriptor.baseURLEnv === undefined
      ? {}
      : { baseURLEnv: Object.freeze([...descriptor.baseURLEnv]) }),
    ...(descriptor.apiKeyEnv === undefined
      ? {}
      : { apiKeyEnv: Object.freeze([...descriptor.apiKeyEnv]) }),
    ...(descriptor.resolveModel === undefined
      ? {}
      : { resolveModel: descriptor.resolveModel }),
    ...(descriptor.probeModels === undefined
      ? {}
      : { probeModels: descriptor.probeModels }),
  })
}

/**
 * 校验一份 provider 描述，返回第一个问题；合法时返回 undefined。
 * @param descriptor - 待校验的描述。
 * @returns 问题描述；合法时为 undefined。
 */
export function descriptorError(descriptor: LlmProviderDescriptor): string | undefined {
  if (descriptor === null || typeof descriptor !== 'object') return 'descriptor must be an object'
  if (!isNonEmptyString(descriptor.id)) return 'descriptor.id must be a non-empty string'
  for (const key of ['label', 'settingsKey', 'defaultBaseURL'] as const) {
    const value: unknown = descriptor[key]
    if (value !== undefined && !isNonEmptyString(value)) {
      return `descriptor.${key} must be a non-empty string`
    }
  }
  for (const key of ['baseURLEnv', 'apiKeyEnv'] as const) {
    const value: unknown = descriptor[key]
    if (value === undefined) continue
    if (!Array.isArray(value)) return `descriptor.${key} must be an array`
    for (const entry of value as unknown[]) {
      if (!isNonEmptyString(entry)) return `descriptor.${key}[] must be non-empty strings`
    }
  }
  if (descriptor.resolveModel !== undefined && typeof descriptor.resolveModel !== 'function') {
    return 'descriptor.resolveModel must be a function'
  }
  if (descriptor.probeModels !== undefined && typeof descriptor.probeModels !== 'function') {
    return 'descriptor.probeModels must be a function'
  }
  return undefined
}

/**
 * 校验一份失败策略，返回第一个问题；合法时返回 undefined。
 *
 * 只做结构与取值范围校验：重试次数至少为 1，退避毫秒非负，fallback 目标是
 * 非空 provider（模型可选且非空），两个限流上限都是正整数。
 * @param policy - 待校验的策略。
 * @returns 问题描述；合法时为 undefined。
 */
function policyError(policy: LlmProviderPolicy): string | undefined {
  if (policy === null || typeof policy !== 'object') return 'config.policy must be an object'
  if (policy.retry !== undefined) {
    const retry = policy.retry
    if (retry === null || typeof retry !== 'object') {
      return 'config.policy.retry must be an object'
    }
    if (!Number.isInteger(retry.attempts) || retry.attempts < 1) {
      return 'config.policy.retry.attempts must be a positive integer'
    }
    for (const key of ['baseDelayMs', 'maxDelayMs'] as const) {
      const value: unknown = retry[key]
      if (value !== undefined && (!Number.isInteger(value) || (value as number) < 0)) {
        return `config.policy.retry.${key} must be a non-negative integer`
      }
    }
  }
  if (policy.fallback !== undefined) {
    if (!Array.isArray(policy.fallback)) return 'config.policy.fallback must be an array'
    for (const [index, target] of policy.fallback.entries()) {
      const at = `config.policy.fallback[${index}]`
      if (target === null || typeof target !== 'object') return `${at} must be an object`
      if (!isNonEmptyString(target.provider)) return `${at}.provider must be a non-empty string`
      if (target.model !== undefined && !isNonEmptyString(target.model)) {
        return `${at}.model must be a non-empty string`
      }
    }
  }
  if (policy.limits !== undefined) {
    const limits = policy.limits
    if (limits === null || typeof limits !== 'object') {
      return 'config.policy.limits must be an object'
    }
    for (const key of ['concurrency', 'requestsPerMinute'] as const) {
      const value: unknown = limits[key]
      if (value !== undefined && (!Number.isInteger(value) || (value as number) < 1)) {
        return `config.policy.limits.${key} must be a positive integer`
      }
    }
  }
  return undefined
}

/**
 * 校验一份 provider 配置，返回第一个问题；合法时返回 undefined。
 *
 * 三个生成参数默认值的校验与 `assertValidControls()` 同口径：力度非空、
 * `maxTokens` 正整数、`temperature` 在 [0,2] 内；`headers` 必须是名字与值都
 * 非空的字符串表；`policy` 由 {@link policyError} 单独校验。
 * @param config - 待校验的配置。
 * @returns 问题描述；合法时为 undefined。
 */
export function configError(config: LlmProviderConfig): string | undefined {
  if (config === null || typeof config !== 'object') return 'config must be an object'
  if (config.baseURL !== undefined) {
    if (!isNonEmptyString(config.baseURL)) return 'config.baseURL must be a non-empty string'
    if (!/^https?:\/\//.test(config.baseURL)) {
      return 'config.baseURL must start with "http://" or "https://"'
    }
  }
  if (config.apiKey !== undefined && !isNonEmptyString(config.apiKey)) {
    return 'config.apiKey must be a non-empty string'
  }
  if (config.apiKeyEnv !== undefined && !isNonEmptyString(config.apiKeyEnv)) {
    return 'config.apiKeyEnv must be a non-empty string'
  }
  if (config.apiKey !== undefined && config.apiKeyEnv !== undefined) {
    return 'config.apiKey and config.apiKeyEnv are mutually exclusive'
  }
  if (config.headers !== undefined) {
    const headers: unknown = config.headers
    if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
      return 'config.headers must be an object'
    }
    for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
      if (name.trim() === '') return 'config.headers must not contain an empty header name'
      if (typeof value !== 'string' || value.trim() === '') {
        return `config.headers.${name} must be a non-empty string`
      }
    }
  }
  if (config.reasoningEffort !== undefined && !isNonEmptyString(config.reasoningEffort)) {
    return 'config.reasoningEffort must be a non-empty string'
  }
  if (
    config.maxTokens !== undefined
    && (!Number.isInteger(config.maxTokens) || config.maxTokens <= 0)
  ) {
    return 'config.maxTokens must be a positive integer'
  }
  if (
    config.temperature !== undefined
    && (typeof config.temperature !== 'number'
      || !Number.isFinite(config.temperature)
      || config.temperature < 0
      || config.temperature > 2)
  ) {
    return 'config.temperature must be a number within [0,2]'
  }
  if (config.policy !== undefined) {
    const problem = policyError(config.policy)
    if (problem !== undefined) return problem
  }
  return undefined
}
