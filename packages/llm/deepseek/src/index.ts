/**
 * DeepSeek provider：通用 OpenAI 兼容实现的一个预设。
 *
 * 协议细节在 `@new-harness/llm-openai`；这里只固定 base URL、key 环境变量
 * 与错误信息里的 provider 名。
 *
 * @module @new-harness/llm-deepseek
 */

import { OpenAICompatibleProvider, probeOpenAIModels } from '@new-harness/llm-openai'
import { mergeModelCatalog } from '@new-harness/llm'
import type {
  LlmModelInfo,
  LlmModelProbeInput,
  LlmModelResolveInput,
  LlmProvider,
  LlmProviderCreateInput,
  LlmProviderDescriptor,
} from '@new-harness/llm'
import type { DeepSeekModelProbeOptions, DeepSeekOptions } from './types.ts'

export * from './types.ts'

/**
 * DeepSeek provider 的静态描述。
 *
 * 只列官方文档里的两个模型 id 与显示名；上下文窗口、输出上限、推理力度
 * 等数值没有随包证据，因此不声明。`probeModels` 走 OpenAI 兼容的
 * `GET {baseUrl}/models`，让宿主可以问端点实际提供哪些模型。
 */
export const deepseekDescriptor: LlmProviderDescriptor = Object.freeze({
  id: 'deepseek',
  label: 'DeepSeek',
  settingsKey: 'llm.deepseek',
  defaultBaseURL: 'https://api.deepseek.com',
  baseURLEnv: Object.freeze(['DEEPSEEK_BASE_URL']),
  apiKeyEnv: Object.freeze(['DEEPSEEK_API_KEY']),
  models: Object.freeze([
    Object.freeze({ id: 'deepseek-chat', label: 'DeepSeek Chat' }),
    Object.freeze({ id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' }),
  ]),
  resolveModel: (input: LlmModelResolveInput) => resolveDeepSeekModel(input),
  probeModels: (input: LlmModelProbeInput) => probeDeepSeekModelsFromConfig(input),
})

/**
 * 向注册表报告某个精确模型的调用能力。
 *
 * 现在读描述目录与配置里的模型覆盖（`config.models`），合并规则与注册表
 * 目录一致；模型未命中时返回 undefined，调用面就按「模型未列出」处理。
 * 以后要换成真实探测或端点 listing 查询时，把这个函数体换成对端点的请求
 * 即可——注册表只消费返回的 `LlmModelInfo`，不关心它来自哪里。
 * @param input - 要解析的模型名与当前生效的配置。
 * @returns 该模型的能力；模型未命中时为 undefined。
 */
export function resolveDeepSeekModel(
  input: LlmModelResolveInput,
): Promise<LlmModelInfo | undefined> {
  if (input.signal?.aborted === true) {
    const error = new Error('model lookup cancelled')
    error.name = 'AbortError'
    return Promise.reject(error)
  }
  const catalog = mergeModelCatalog(deepseekDescriptor.models ?? [], input.config.models)
  return Promise.resolve(catalog.find((model) => model.id === input.model))
}

/**
 * 按顺序取第一个已设置且非空的环境变量值。
 * @param names - 环境变量名列表；省略或为空时直接返回 undefined。
 * @returns 首个非空值；全部缺失时为 undefined。
 */
function firstEnv(names: readonly string[] | undefined): string | undefined {
  for (const name of names ?? []) {
    const value = process.env[name]
    if (value !== undefined && value.trim() !== '') return value
  }
  return undefined
}

/** DeepSeek 的流式 provider。 */
export class DeepSeekProvider extends OpenAICompatibleProvider {
  /**
   * @param options - key 来源、base URL 与可注入的 fetch。
   */
  constructor(options: DeepSeekOptions = {}) {
    super({
      ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      apiKeyEnv: options.apiKeyEnv ?? 'DEEPSEEK_API_KEY',
      baseUrl: options.baseUrl ?? 'https://api.deepseek.com',
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      name: 'deepseek',
    })
  }
}

/**
 * 便捷构造一个 DeepSeek provider。
 * @param options - key 来源、base URL 与可注入的 fetch。
 * @returns 新的 provider 实例。
 */
export function createDeepSeekProvider(options: DeepSeekOptions = {}): DeepSeekProvider {
  return new DeepSeekProvider(options)
}

/**
 * 由描述与调用方配置构造一个 DeepSeek provider。
 *
 * 解析顺序：baseURL 取 `config.baseURL`、`DEEPSEEK_BASE_URL`、描述里的默认值；
 * apiKey 取 `options.apiKey`、`config.apiKeyEnv` 指定的环境变量、描述里的第一个
 * 密钥环境变量；密钥环境变量名同时传给 provider，用于缺 key 时的报错文本。
 * 配置合法性由 registry 的 `mountProvider()`/`configure()` 负责，这里不再重复校验。
 * @param input - 本次调用的 route 与当前生效的配置。
 * @param options - 显式 apiKey 与可注入的 fetch（测试用）。
 * @returns 为这次调用服务的 provider。
 */
export function createDeepSeekProviderFromConfig(
  input: LlmProviderCreateInput,
  options: { apiKey?: string; fetch?: typeof fetch } = {},
): LlmProvider {
  const apiKeyEnv = input.config.apiKeyEnv ?? deepseekDescriptor.apiKeyEnv?.[0] ?? 'DEEPSEEK_API_KEY'
  const apiKey = options.apiKey ?? firstEnv([apiKeyEnv])
  return createDeepSeekProvider({
    apiKeyEnv,
    baseUrl: input.config.baseURL
      ?? firstEnv(deepseekDescriptor.baseURLEnv)
      ?? deepseekDescriptor.defaultBaseURL
      ?? 'https://api.deepseek.com',
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  })
}

/**
 * 按当前配置探测 DeepSeek 端点提供的模型列表。
 *
 * 复用 OpenAI 兼容实现（`GET {baseUrl}/models`），baseURL 与密钥环境变量的
 * 解析顺序与 {@link createDeepSeekProviderFromConfig} 一致：`config.baseURL`、
 * `DEEPSEEK_BASE_URL`、描述默认值。失败按 `LlmProviderError` 分类抛出，
 * 不写死任何模型清单。探测默认带 10 秒超时，可用 `timeoutMs` 调整。
 * @param input - 探测目标的路由（只有 provider）与当前生效的配置。
 * @param options - 显式 apiKey、可注入的 fetch（测试用）与探测超时。
 * @returns 冻结的模型元数据列表。
 */
export function probeDeepSeekModelsFromConfig(
  input: LlmModelProbeInput,
  options: DeepSeekModelProbeOptions = {},
): Promise<readonly LlmModelInfo[]> {
  const apiKeyEnv = input.config.apiKeyEnv ?? deepseekDescriptor.apiKeyEnv?.[0] ?? 'DEEPSEEK_API_KEY'
  const apiKey = options.apiKey ?? firstEnv([apiKeyEnv])
  return probeOpenAIModels({
    apiKeyEnv,
    baseUrl: input.config.baseURL
      ?? firstEnv(deepseekDescriptor.baseURLEnv)
      ?? deepseekDescriptor.defaultBaseURL
      ?? 'https://api.deepseek.com',
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    name: 'deepseek',
  })
}
