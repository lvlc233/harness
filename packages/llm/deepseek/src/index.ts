/**
 * DeepSeek provider：通用 OpenAI 兼容实现的一个预设。
 *
 * 协议细节在 `@new-harness/llm-openai`；这里只固定 base URL、key 环境变量
 * 与错误信息里的 provider 名。
 *
 * @module @new-harness/llm-deepseek
 */

import { OpenAICompatibleProvider, probeOpenAIModels } from '@new-harness/llm-openai'
import type {
  LlmModelInfo,
  LlmModelProbeInput,
  LlmProvider,
  LlmProviderCreateInput,
  LlmProviderDescriptor,
} from '@new-harness/llm'
import type { DeepSeekModelProbeOptions, DeepSeekOptions } from './types.ts'

export * from './types.ts'

/**
 * DeepSeek provider 的静态描述。
 *
 * 不列任何模型：目录由注册表的 `refreshModels()` 向端点发现后缓存。
 * `probeModels` 走 OpenAI 兼容的 `GET {baseUrl}/models`，让宿主可以问端点
 * 实际提供哪些模型。
 */
export const deepseekDescriptor: LlmProviderDescriptor = Object.freeze({
  id: 'deepseek',
  label: 'DeepSeek',
  settingsKey: 'llm.deepseek',
  defaultBaseURL: 'https://api.deepseek.com',
  baseURLEnv: Object.freeze(['DEEPSEEK_BASE_URL']),
  apiKeyEnv: Object.freeze(['DEEPSEEK_API_KEY']),
  probeModels: (input: LlmModelProbeInput) => probeDeepSeekModelsFromConfig(input),
})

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
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      // 思考模式要求把上一轮的 reasoning_content 原样带回，否则下一步直接 400。
      replayReasoning: true,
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
 * `config.headers` 原样作为额外请求头，真正调用与模型发现都带上。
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
  const apiKey = options.apiKey ?? input.config.apiKey ?? firstEnv([apiKeyEnv])
  // 显式 headers 优先；没写时沿用部署约定：opencode 网关的会话头来自环境变量。
  const opencodeSession = process.env.OPENCODE_SESSION_ID ?? process.env.DEEPSEEK_SESSION_ID
  const headers = input.config.headers
    ?? (opencodeSession === undefined ? undefined : { 'x-opencode-session': opencodeSession })
  return createDeepSeekProvider({
    apiKeyEnv,
    baseUrl: input.config.baseURL
      ?? firstEnv(deepseekDescriptor.baseURLEnv)
      ?? deepseekDescriptor.defaultBaseURL
      ?? 'https://api.deepseek.com',
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(headers === undefined ? {} : { headers }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  })
}

/**
 * 按当前配置探测 DeepSeek 端点提供的模型列表。
 *
 * 复用 OpenAI 兼容实现（`GET {baseUrl}/models`），baseURL 与密钥环境变量的
 * 解析顺序与 {@link createDeepSeekProviderFromConfig} 一致：`config.baseURL`、
 * `DEEPSEEK_BASE_URL`、描述默认值；`config.headers` 同样带上，网关要求的自定义头
 * 对发现也生效。失败按 `LlmProviderError` 分类抛出，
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
  const apiKey = options.apiKey ?? input.config.apiKey ?? firstEnv([apiKeyEnv])
  return probeOpenAIModels({
    apiKeyEnv,
    baseUrl: input.config.baseURL
      ?? firstEnv(deepseekDescriptor.baseURLEnv)
      ?? deepseekDescriptor.defaultBaseURL
      ?? 'https://api.deepseek.com',
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(input.config.headers === undefined ? {} : { headers: input.config.headers }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    name: 'deepseek',
  })
}
