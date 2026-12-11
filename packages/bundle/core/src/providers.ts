/**
 * provider 装配：挂载内置预设与 `llm.json` 声明的端点实例，再应用配置。
 *
 * 两种挂载共用一套协议实现。`llm.json` 的 `providers.<id>` 声明了 `protocol`
 * 时，它就是一个端点实例：条目名是端点身份，`label` 是展示名，`baseURL` 是它唯一
 * 的地址来源，内置预设的默认域名与密钥环境变量名都不会被继承。没有声明
 * `protocol` 的条目按内置预设理解——条目名必须是 deepseek、anthropic、openai
 * 之一，否则记 `unknown provider`。
 *
 * 顺序固定为「读取配置 → 挂载描述符 → 逐 provider configure」：挂载只建立
 * provider 身份与发现/能力钩子，配置里的 baseURL、密钥环境变量名、额外请求头、
 * 默认生成参数与失败策略 `policy` 在 configure 时生效。模型目录不在这里建立，只由
 * `ctx.llm.refreshModels()` 从端点发现后填充。
 *
 * 重试、fallback 与限流不再由这里包装 provider：它们记在 provider 配置的
 * `policy` 上，由 `@new-harness/llm` 的策略引擎在每次 attempt 时执行。这里只
 * 做配置面的结构校验与 fallback 目标可达性检查。
 *
 * 配置坏掉不阻断启动：解析与 apply 的问题都收进返回值里的 warning，由
 * `@new-harness/base` 的 `createHarness` 原样放上 `Harness.llmWarnings`。已应用
 * 的策略也写成 warning，`providers` 子命令因此能直接看到它们。
 *
 * @module @new-harness/bundle-core/providers
 */

import type { Context } from 'cordis'
import type {
  LlmFallbackTarget,
  LlmProviderConfig,
  LlmProviderDescriptor,
  LlmProviderBuilder,
  LlmProviderPolicy,
  ModelRoute,
  ProviderFactory,
} from '@new-harness/llm'
import { anthropicDescriptor, createAnthropicProviderFromConfig } from '@new-harness/llm-anthropic'
import { deepseekDescriptor, createDeepSeekProviderFromConfig } from '@new-harness/llm-deepseek'
import { openAIDescriptor, createOpenAIProviderFromConfig } from '@new-harness/llm-openai'
import { loadProviderConfig } from './llm-config.ts'
import type { LlmEndpointDeclaration } from './llm-config.ts'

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
 * 内置预设 id，按挂载顺序。
 *
 * `llm.json` 的 `default.provider` 用“当前部署挂载了哪些 provider”判断是否已知；
 * 声明了 `protocol` 的条目自己算已知，这份列表只覆盖没有声明的那些。入口注入
 * `llmFactory` 时只挂注入的那一个。
 */
export const BUILTIN_PROVIDER_IDS: readonly string[] = Object.freeze(
  builtinProviders({}).map((provider) => provider.descriptor.id),
)

/** 一个内置 provider：静态描述与已绑定入口选项的构建器。 */
interface BuiltinProvider {
  /** 静态描述，用于 `mountProvider()`。 */
  readonly descriptor: LlmProviderDescriptor
  /** 每次调用构建 provider 的构建器。 */
  readonly builder: LlmProviderBuilder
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
      builder: (input) => createDeepSeekProviderFromConfig(input, {
        ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      }),
    },
    {
      descriptor: anthropicDescriptor,
      builder: (input) => createAnthropicProviderFromConfig(input, {
        ...(options.anthropicApiKey === undefined ? {} : { apiKey: options.anthropicApiKey }),
      }),
    },
    {
      descriptor: openAIDescriptor,
      builder: (input) => createOpenAIProviderFromConfig(input, {
        ...(options.openaiApiKey === undefined ? {} : { apiKey: options.openaiApiKey }),
      }),
    },
  ]
}

/**
 * 给一个端点实例造描述符。
 *
 * 端点只由配置定义：身份取条目名，展示名取 `label`，默认 baseURL 取 `baseURL`。
 * 内置预设的 `defaultBaseURL`、`baseURLEnv`、`apiKeyEnv` 一律不继承——否则一个
 * 没写密钥的端点会悄悄用上 OpenAI 的 key 与域名，失败变成「能用但答的是别人」。
 * 协议能力（发现与模型解析）来自该协议的适配器。
 * @param id - 端点身份，即 `llm.json` 里的条目名。
 * @param declaration - 条目声明的协议与展示名。
 * @param baseURL - 条目声明的 baseURL。
 * @returns 可直接挂载的描述符。
 */
function endpointDescriptor(
  id: string,
  declaration: LlmEndpointDeclaration,
  baseURL: string,
): LlmProviderDescriptor {
  const protocol = declaration.protocol === 'anthropic' ? anthropicDescriptor : openAIDescriptor
  return Object.freeze({
    id,
    label: declaration.label,
    defaultBaseURL: baseURL,
    ...(protocol.probeModels === undefined ? {} : { probeModels: protocol.probeModels }),
    ...(protocol.resolveModel === undefined ? {} : { resolveModel: protocol.resolveModel }),
  })
}

/**
 * 端点实例的构建器：按声明的协议取适配器，并把端点描述符交给它。
 * @param descriptor - 已造好的端点描述符。
 * @param declaration - 条目声明。
 * @returns 供 `mountProvider()` 使用的构建器。
 */
function endpointBuilder(
  descriptor: LlmProviderDescriptor,
  declaration: LlmEndpointDeclaration,
): LlmProviderBuilder {
  return (input) => (declaration.protocol === 'anthropic'
    ? createAnthropicProviderFromConfig(input, { descriptor })
    : createOpenAIProviderFromConfig(input, { descriptor }))
}

/**
 * 把一条 fallback 目标压成展示文本。
 * @param target - 已生效的目标。
 * @returns `provider/model`，省略模型时用 `provider/*`。
 */
function formatFallback(target: LlmFallbackTarget): string {
  return `${target.provider}/${target.model ?? '*'}`
}

/**
 * 把一条已应用的策略整理成诊断文本。
 * @param id - provider id。
 * @param policy - 已应用的策略。
 * @returns `llm.json: providers.<id>.policy applied (...)` 形状的 warning。
 */
function policyNotice(id: string, policy: LlmProviderPolicy): string {
  const parts: string[] = []
  if (policy.retry !== undefined) parts.push(`retry=${policy.retry.attempts}`)
  if (policy.fallback !== undefined) {
    parts.push(`fallback=${policy.fallback.map(formatFallback).join(',')}`)
  }
  if (policy.limits !== undefined) {
    parts.push(
      `limits=${policy.limits.concurrency ?? '-'}/${policy.limits.requestsPerMinute ?? '-'}`,
    )
  }
  return `llm.json: providers.${id}.policy applied (${parts.join(' ')})`
}

/**
 * 丢掉 fallback 链里目标 provider 未挂载的条目，并产出诊断。
 *
 * 注册表在调用时只认已挂载的 provider，未挂载的目标必然失败；这里提前丢弃并
 * 留 warning，让 `providers` 子命令能直接看到写错的条目。过滤后没有目标时
 * 省略 `fallback`，其余策略字段原样保留；整条策略都没有内容时返回 undefined。
 * @param id - 声明策略的 provider id。
 * @param policy - 解析出的策略。
 * @param mounted - 已挂载的 provider id。
 * @param warnings - 诊断收集数组。
 * @returns 可交给 `configure()` 的策略；没有可应用字段时为 undefined。
 */
function reachablePolicy(
  id: string,
  policy: LlmProviderPolicy,
  mounted: ReadonlySet<string>,
  warnings: string[],
): LlmProviderPolicy | undefined {
  let fallback: readonly LlmFallbackTarget[] | undefined
  if (policy.fallback !== undefined) {
    const kept: LlmFallbackTarget[] = []
    for (const [index, target] of policy.fallback.entries()) {
      if (!mounted.has(target.provider)) {
        warnings.push(
          `llm.json: providers.${id}.policy.fallback[${index}].provider "${target.provider}"`
          + ' is not mounted and was ignored',
        )
        continue
      }
      kept.push(target)
    }
    if (kept.length > 0) fallback = Object.freeze(kept)
  }
  if (policy.retry === undefined && fallback === undefined && policy.limits === undefined) {
    return undefined
  }
  return Object.freeze({
    ...(policy.retry === undefined ? {} : { retry: policy.retry }),
    ...(fallback === undefined ? {} : { fallback }),
    ...(policy.limits === undefined ? {} : { limits: policy.limits }),
  })
}

/**
 * 把已解析的 provider 配置应用到已挂载的 provider。
 *
 * 配置里出现未挂载的 provider id 时记一条
 * `llm.json: unknown provider "<id>"`；`configure()` 判定配置不可用时记一条
 * 带原因的 warning，但不回滚其它 provider。策略里的 fallback 目标先按已挂载
 * provider 过滤；成功应用的策略写成一条 `policy applied (...)` 诊断。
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
    const policy = config.policy === undefined
      ? undefined
      : reachablePolicy(id, config.policy, mounted, warnings)
    const applied: LlmProviderConfig = {
      ...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
      ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
      ...(config.apiKeyEnv === undefined ? {} : { apiKeyEnv: config.apiKeyEnv }),
      ...(config.headers === undefined ? {} : { headers: config.headers }),
      ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
      ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
      ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
      ...(policy === undefined ? {} : { policy }),
    }
    const info = ctx.llm.configure(id, applied)
    if (!info.configured) {
      warnings.push(
        `llm.json: provider "${id}" config rejected: ${info.error ?? 'invalid provider config'}`,
      )
    } else if (policy !== undefined) {
      warnings.push(policyNotice(id, policy))
    }
  }
  return Object.freeze(warnings)
}

/**
 * 用描述符与配置器挂载 provider，并应用 `llm.json`。
 *
 * 装配顺序是「端点实例 → 内置预设 → 应用配置」：端点实例的 id 与内置预设重名时
 * 预设让位，同一个 id 只挂一次。注入 `llmFactory` 时只注册注入的工厂，配置与
 * 策略照样 apply，fallback 目标因其它 provider 没有挂载而全部记 warning 忽略。
 * 顶层 `default` 的 provider 同样按本次装配的 provider 集合校验，未知时丢弃并留
 * warning。
 * @param ctx - harness context，需已 `use(LlmRegistry)`。
 * @param route - 当前 route；注入工厂时用它作为注册的 provider id。
 * @param options - 注入工厂、密钥与 home。
 * @returns 配置加载与 apply 的诊断。
 */
export async function registerProviders(
  ctx: Context,
  route: ModelRoute,
  options: ProviderMountOptions,
): Promise<ProviderMountResult> {
  // 当前装配会挂载哪些 provider：内置三个，或入口注入的那一个。`default.provider`
  // 必须命中这份集合，否则解析期就丢掉它并留 warning。
  const knownProviders = options.llmFactory === undefined ? BUILTIN_PROVIDER_IDS : [route.provider]
  const loaded = await loadProviderConfig(options.home, { knownProviders })
  const warnings: string[] = [...loaded.warnings]

  if (options.llmFactory !== undefined) {
    ctx.llm.register(route.provider, options.llmFactory)
    warnings.push(...applyProviderConfigs(ctx, loaded.providers))
    return Object.freeze({ warnings: Object.freeze(warnings) })
  }

  const builtins = builtinProviders(options)
  const configs: Record<string, LlmProviderConfig> = { ...loaded.providers }
  // 显式选项优先于文件：直接传进来的 baseURL 是本次运行的意图。
  if (options.openaiBaseUrl !== undefined) {
    configs.openai = { ...configs.openai, baseURL: options.openaiBaseUrl }
  }
  // 端点实例先挂：它的 baseURL 只来自配置，没有可用 baseURL 就不挂，让配置面的
  // 错误留在配置面，不带一个指向别人域名的 provider 进注册表。
  for (const [id, declaration] of Object.entries(loaded.endpoints)) {
    const baseURL = loaded.providers[id]?.baseURL
    if (baseURL === undefined) {
      warnings.push(
        `llm.json: providers.${id} declares protocol "${declaration.protocol}"`
        + ' without baseURL and was not mounted',
      )
      continue
    }
    const descriptor = endpointDescriptor(id, declaration, baseURL)
    ctx.llm.mountProvider(descriptor, endpointBuilder(descriptor, declaration))
  }
  for (const builtin of builtins) {
    // 声明了 protocol 的内置 id 已经是端点实例，预设不再挂同一个 id。
    if (loaded.endpoints[builtin.descriptor.id] !== undefined) continue
    ctx.llm.mountProvider(builtin.descriptor, builtin.builder)
  }
  warnings.push(...applyProviderConfigs(ctx, configs))
  return Object.freeze({ warnings: Object.freeze(warnings) })
}
