/**
 * provider 装配：按内置描述符挂载三个 provider，并应用 `<home>/llm.json` 配置。
 *
 * 顺序固定为「挂载描述符 → 读取配置 → 逐 provider configure」：挂载只建立
 * 静态目录，配置文件里的 baseURL、密钥环境变量名与模型覆盖在 configure 时
 * 生效，因此同一个 provider 的目录能带上用户补的元数据。
 *
 * 配置坏掉不阻断启动：解析与 apply 的问题都收进返回值里的 warning，
 * 由 `@new-harness/base` 的 `createHarness` 原样放上 `Harness.llmWarnings`。
 *
 * @module @new-harness/bundle-core/providers
 */

import type { Context } from 'cordis'
import type {
  LlmProviderBuilder,
  LlmProviderConfig,
  ModelRoute,
  ProviderFactory,
} from '@new-harness/llm'
import { anthropicDescriptor, createAnthropicProviderFromConfig } from '@new-harness/llm-anthropic'
import { deepseekDescriptor, createDeepSeekProviderFromConfig } from '@new-harness/llm-deepseek'
import { openAIDescriptor, createOpenAIProviderFromConfig } from '@new-harness/llm-openai'
import { createRetryingProvider, retryFactory } from '@new-harness/llm-retry'
import { loadProviderConfig } from './llm-config.ts'

/** 注册 provider 需要的选项。 */
export interface ProviderOptions {
  /** 注入的 provider 工厂；提供时覆盖内置供应商。 */
  readonly llmFactory?: ProviderFactory
  /** DeepSeek API key。 */
  readonly apiKey?: string
  /** Anthropic API key。 */
  readonly anthropicApiKey?: string
  /** OpenAI 兼容端点；给出时覆盖 `<home>/llm.json` 里的 baseURL。 */
  readonly openaiBaseUrl?: string
  /** OpenAI API key。 */
  readonly openaiApiKey?: string
  /** 首个流事件前的重试次数。 */
  readonly retries?: number
}

/** {@link registerProviders} 的完整选项：在 provider 选项上补 home。 */
export interface ProviderMountOptions extends ProviderOptions {
  /** harness home；从 `<home>/llm.json` 读取 provider 配置。 */
  readonly home: string
}

/** {@link registerProviders} 的结果。 */
export interface ProviderMountResult {
  /** 配置加载与 apply 的 warning；没有诊断时为空数组。 */
  readonly warnings: readonly string[]
}

/**
 * 把已解析的 provider 配置应用到已挂载的 provider。
 *
 * 配置里出现未挂载的 provider id 时记一条
 * `llm.json: unknown provider "<id>"`；`configure()` 判定配置不可用时记一条
 * 带原因的 warning，但不回滚其它 provider。没有配置的 provider 保持原状。
 * @param ctx - 已经有 `ctx.llm` 的 harness context。
 * @param configs - 按 provider id 索引的配置。
 * @returns 本次 apply 产生的 warning，按配置里的 provider 顺序。
 */
export function applyProviderConfigs(
  ctx: Context,
  configs: Readonly<Record<string, LlmProviderConfig>>,
): readonly string[] {
  const mounted = new Set(ctx.llm.listProviders().map((provider) => provider.id))
  const warnings: string[] = []
  for (const [id, config] of Object.entries(configs)) {
    if (!mounted.has(id)) {
      warnings.push(`llm.json: unknown provider "${id}"`)
      continue
    }
    const info = ctx.llm.configure(id, config)
    if (!info.configured) {
      warnings.push(
        `llm.json: provider "${id}" config rejected: ${info.error ?? 'invalid provider config'}`,
      )
    }
  }
  return Object.freeze(warnings)
}

/**
 * 用描述符与配置构造器挂载内置 provider，并应用 `llm.json`。
 *
 * 内置路径挂载 deepseek、anthropic、openai 三个 provider；注入 `llmFactory`
 * 时只注册注入的工厂（旧语义），配置文件里 id 匹配的配置照样 apply。
 * 重试包装只包 provider 构建，不改变配置面。
 * @param ctx - harness context，需已 `use(LlmRegistry)`。
 * @param route - 当前 route；注入工厂时用它作为注册的 provider id。
 * @param options - 注入工厂、密钥、重试与 home。
 * @returns 配置加载与 apply 的 warning。
 */
export async function registerProviders(
  ctx: Context,
  route: ModelRoute,
  options: ProviderMountOptions,
): Promise<ProviderMountResult> {
  const retries = options.retries ?? 0
  if (!Number.isInteger(retries) || retries < 0) throw new Error('retries must be a non-negative integer')
  const loaded = await loadProviderConfig(options.home)
  const warnings: string[] = [...loaded.warnings]
  if (options.llmFactory !== undefined) {
    const factory = retries === 0 ? options.llmFactory : retryFactory(options.llmFactory, { retries })
    ctx.llm.register(route.provider, factory)
    warnings.push(...applyProviderConfigs(ctx, loaded.providers))
    return Object.freeze({ warnings: Object.freeze(warnings) })
  }
  const wrap = (build: LlmProviderBuilder): LlmProviderBuilder => retries === 0
    ? build
    : (input) => createRetryingProvider(build(input), { retries })
  ctx.llm.mountProvider(deepseekDescriptor, wrap((input) => createDeepSeekProviderFromConfig(input, {
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
  })))
  ctx.llm.mountProvider(anthropicDescriptor, wrap((input) => createAnthropicProviderFromConfig(input, {
    ...(options.anthropicApiKey === undefined ? {} : { apiKey: options.anthropicApiKey }),
  })))
  ctx.llm.mountProvider(openAIDescriptor, wrap((input) => createOpenAIProviderFromConfig(input, {
    ...(options.openaiApiKey === undefined ? {} : { apiKey: options.openaiApiKey }),
  })))
  const configs: Record<string, LlmProviderConfig> = { ...loaded.providers }
  // 显式选项优先于文件：直接传进来的 baseURL 是本次运行的意图。
  if (options.openaiBaseUrl !== undefined) {
    configs.openai = { ...configs.openai, baseURL: options.openaiBaseUrl }
  }
  warnings.push(...applyProviderConfigs(ctx, configs))
  return Object.freeze({ warnings: Object.freeze(warnings) })
}
