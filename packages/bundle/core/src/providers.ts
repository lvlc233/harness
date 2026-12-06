/**
 * provider 装配：按内置描述符挂载三个 provider，应用 `<home>/llm.json` 配置，
 * 再按声明套上重试、fallback 与限流。
 *
 * 顺序固定为「读取配置 → 挂载描述符 → 逐 provider configure」：挂载只建立
 * provider 身份与发现/能力钩子，配置里的 baseURL、密钥环境变量名与默认生成参数
 * 在 configure 时生效；模型目录不在这里建立，只由 `ctx.llm.refreshModels()` 从
 * 端点发现后填充。fallback 目标与限流配额在
 * 挂载前就按同一份配置算好：配额只建一次、所有调用共享，fallback 链只建一次、
 * 目标 provider 用同一份解析后的配置构建。
 *
 * 包装顺序（从外到内）是「限流 → fallback → 重试 → provider」：一次逻辑调用
 * 占一个并发/配额，重试在单次尝试内部进行，重试耗尽后才切下一个 provider。
 *
 * 配置坏掉不阻断启动：解析与 apply 的问题都收进返回值里的 warning，由
 * `@new-harness/base` 的 `createHarness` 原样放上 `Harness.llmWarnings`。已应用
 * 的 limits/fallback 也写成 warning，`providers` 子命令因此能直接看到它们。
 *
 * @module @new-harness/bundle-core/providers
 */

import type { Context } from 'cordis'
import type {
  LlmProvider,
  LlmProviderBuilder,
  LlmProviderConfig,
  LlmProviderCreateInput,
  LlmProviderDescriptor,
  ModelRoute,
  ProviderFactory,
} from '@new-harness/llm'
import { anthropicDescriptor, createAnthropicProviderFromConfig } from '@new-harness/llm-anthropic'
import { deepseekDescriptor, createDeepSeekProviderFromConfig } from '@new-harness/llm-deepseek'
import { openAIDescriptor, createOpenAIProviderFromConfig } from '@new-harness/llm-openai'
import { createLimiter, fallbackProvider } from '@new-harness/llm-resilience'
import type { FallbackTarget } from '@new-harness/llm-resilience'
import { retryFactory } from '@new-harness/llm-retry'
import { loadProviderConfig } from './llm-config.ts'
import type { ProviderFallback, ProviderLimits } from './llm-config.ts'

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

/** 一个内置 provider：静态描述与已绑定入口选项的构建器。 */
interface BuiltinProvider {
  /** 静态描述，用于 `mountProvider()`。 */
  readonly descriptor: LlmProviderDescriptor
  /** 每次调用构建 provider 的构建器。 */
  readonly build: LlmProviderBuilder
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
 * 按入口选项组装三个内置 provider 的描述符与构建器。
 *
 * 顺序就是挂载顺序，保持与拆分前一致：deepseek、anthropic、openai。
 * @param options - provider 入口选项（显式 API key）。
 * @returns 固定顺序的内置 provider 列表。
 */
function builtinProviders(options: ProviderOptions): readonly BuiltinProvider[] {
  return [
    {
      descriptor: deepseekDescriptor,
      build: (input) => createDeepSeekProviderFromConfig(input, {
        ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      }),
    },
    {
      descriptor: anthropicDescriptor,
      build: (input) => createAnthropicProviderFromConfig(input, {
        ...(options.anthropicApiKey === undefined ? {} : { apiKey: options.anthropicApiKey }),
      }),
    },
    {
      descriptor: openAIDescriptor,
      build: (input) => createOpenAIProviderFromConfig(input, {
        ...(options.openaiApiKey === undefined ? {} : { apiKey: options.openaiApiKey }),
      }),
    },
  ]
}

/**
 * 把已应用的限流配置写成一条诊断。
 * @param limits - 已生效的限流配置。
 * @returns `llm.json: limits applied (...)` 形状的 warning 文本。
 */
function limitsNotice(limits: ProviderLimits): string {
  const parts: string[] = []
  if (limits.concurrency !== undefined) parts.push(`concurrency=${limits.concurrency}`)
  if (limits.requestsPerMinute !== undefined) {
    parts.push(`requestsPerMinute=${limits.requestsPerMinute}`)
  }
  return `llm.json: limits applied (${parts.join(', ')})`
}

/**
 * 把 fallback 声明整理成每个主 provider 的目标链，并产出应用/忽略的诊断。
 *
 * `provider` 与 `to` 都必须属于已挂载的 provider，`to` 还要与 `provider` 不同；
 * 不合格的整条忽略并留 warning。合格条目按文件顺序追加到对应主 provider 的
 * 目标链后面。
 * @param entries - `llm.json` 里的 fallback 声明。
 * @param mounted - 已挂载的 provider id。
 * @returns 按主 provider 分组的目标链，以及应用/忽略诊断。
 */
function resolveFallbacks(
  entries: readonly ProviderFallback[],
  mounted: ReadonlySet<string>,
): {
  readonly chains: ReadonlyMap<string, readonly ProviderFallback[]>
  readonly warnings: readonly string[]
} {
  const chains = new Map<string, ProviderFallback[]>()
  const warnings: string[] = []
  for (const [index, entry] of entries.entries()) {
    const at = `llm.json: fallback[${index}]`
    if (!mounted.has(entry.provider)) {
      warnings.push(`${at}.provider "${entry.provider}" is not mounted and was ignored`)
      continue
    }
    if (!mounted.has(entry.to)) {
      warnings.push(`${at}.to "${entry.to}" is not mounted and was ignored`)
      continue
    }
    if (entry.to === entry.provider) {
      warnings.push(`${at}.to "${entry.to}" must differ from provider and was ignored`)
      continue
    }
    const chain = chains.get(entry.provider)
    if (chain === undefined) chains.set(entry.provider, [entry])
    else chain.push(entry)
    const model = entry.model === undefined ? '' : ` (model "${entry.model}")`
    warnings.push(`${at} applied: "${entry.provider}" → "${entry.to}"${model}`)
  }
  return { chains, warnings: Object.freeze(warnings) }
}

/**
 * 用描述符与配置构造器挂载内置 provider，并应用 `llm.json`。
 *
 * 内置路径挂载 deepseek、anthropic、openai 三个 provider；注入 `llmFactory`
 * 时只注册注入的工厂（旧语义），配置、限流照样生效，fallback 声明因其它
 * provider 没有挂载而全部记 warning 忽略。重试、fallback 与限流都只包 provider
 * 构建，不改变配置面与事件形状。
 * @param ctx - harness context，需已 `use(LlmRegistry)`。
 * @param route - 当前 route；注入工厂时用它作为注册的 provider id。
 * @param options - 注入工厂、密钥、重试与 home。
 * @returns 配置加载、apply 与韧性装配的 warning。
 */
export async function registerProviders(
  ctx: Context,
  route: ModelRoute,
  options: ProviderMountOptions,
): Promise<ProviderMountResult> {
  const retries = options.retries ?? 0
  if (!Number.isInteger(retries) || retries < 0) {
    throw new Error('retries must be a non-negative integer')
  }
  const loaded = await loadProviderConfig(options.home)
  const warnings: string[] = [...loaded.warnings]
  // 配额与 fallback 链都是启动时装配：建一次，所有调用共享。
  const limiter = loaded.limits === undefined ? undefined : createLimiter(loaded.limits)
  if (loaded.limits !== undefined) warnings.push(limitsNotice(loaded.limits))
  const retry = (factory: ProviderFactory): ProviderFactory => (
    retries === 0 ? factory : retryFactory(factory, { retries })
  )
  const limited = (factory: ProviderFactory): ProviderFactory => (
    limiter === undefined
      ? factory
      : (target) => limiter.wrap(factory(target))
  )

  if (options.llmFactory !== undefined) {
    // 注入工厂路径没有内置 provider 可切，fallback 声明只能忽略。
    ctx.llm.register(route.provider, limited(retry(options.llmFactory)))
    warnings.push(...applyProviderConfigs(ctx, loaded.providers))
    for (const [index] of loaded.fallback.entries()) {
      warnings.push(
        `llm.json: fallback[${index}] is ignored because only the injected llmFactory provider is mounted`,
      )
    }
    return Object.freeze({ warnings: Object.freeze(warnings) })
  }

  const builtins = builtinProviders(options)
  const builds = new Map(builtins.map((builtin) => [builtin.descriptor.id, builtin.build]))
  const configs: Record<string, LlmProviderConfig> = { ...loaded.providers }
  // 显式选项优先于文件：直接传进来的 baseURL 是本次运行的意图。
  if (options.openaiBaseUrl !== undefined) {
    configs.openai = { ...configs.openai, baseURL: options.openaiBaseUrl }
  }
  const resolved = resolveFallbacks(loaded.fallback, new Set(builds.keys()))
  for (const builtin of builtins) {
    const targets: FallbackTarget[] = (resolved.chains.get(builtin.descriptor.id) ?? []).map((entry) => {
      // resolveFallbacks 已按已挂载 provider 过滤，所以这里一定有构建器。
      const targetBuild = builds.get(entry.to)!
      return {
        provider: entry.to,
        ...(entry.model === undefined ? {} : { model: entry.model }),
        // 目标 provider 用同一份解析后的配置构建；配置坏掉的目标会在调用时按
        // provider 失败上报，不影响主 provider。
        factory: retry((target: ModelRoute) => targetBuild({
          route: target,
          config: configs[entry.to] ?? {},
        })),
      }
    })
    ctx.llm.mountProvider(builtin.descriptor, (input: LlmProviderCreateInput): LlmProvider => {
      const primary = retry((target: ModelRoute) => builtin.build({
        route: target,
        config: input.config,
      }))
      const factory = targets.length === 0 ? primary : fallbackProvider(primary, targets)
      return limited(factory)(input.route)
    })
  }
  warnings.push(...applyProviderConfigs(ctx, configs))
  warnings.push(...resolved.warnings)
  return Object.freeze({ warnings: Object.freeze(warnings) })
}
