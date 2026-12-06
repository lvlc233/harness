/**
 * 调用参数的组装：先向适配器取模型能力，再把显式 controls、provider 配置默认值
 * 与模型能力按固定顺序合并成一份冻结的 `LlmPreparedCall`。
 *
 * 不读发现缓存、不持有注册表：注册表只负责查表，把配置与能力钩子交给这里。
 * 形状词汇在 `types.ts`。
 *
 * @module @new-harness/llm/prepare
 */

import { LlmError, LlmProviderError } from './types.ts'
import type {
  LlmCallControls,
  LlmModelInfo,
  LlmModelResolver,
  LlmPreparedCall,
  LlmProviderConfig,
  ModelRoute,
} from './types.ts'
import { modelCatalogError, normalizeModel } from './catalog.ts'
import { providerFailure } from './failure.ts'
import { abortError, throwIfAborted } from './policy.ts'
import { assertValidControls } from './request.ts'

/**
 * 向适配器现场取一次精确模型能力。
 *
 * 没有 `resolveModel` 钩子、模型未被适配器识别（返回 undefined）时返回
 * undefined，调用面就按「模型未列出」处理。钩子抛出的分类失败与返回的
 * 非法结构都按 provider 失败抛出，不悄悄降级成「未列出」：能力查不到和
 * 适配器坏了是两件事。
 * @param route - 本次要调用的 route。
 * @param config - 该 route 所属 provider 的当前配置。
 * @param resolver - 适配器的能力钩子；没有时 undefined。
 * @param signal - 可选的取消信号。
 * @returns 冻结的模型能力，或 undefined。
 */
async function resolveCallModel(
  route: ModelRoute,
  config: LlmProviderConfig,
  resolver: LlmModelResolver | undefined,
  signal?: AbortSignal,
): Promise<LlmModelInfo | undefined> {
  if (resolver === undefined) return undefined
  throwIfAborted(signal)
  let resolved: LlmModelInfo | undefined
  try {
    resolved = await resolver({ model: route.model, config, ...(signal === undefined ? {} : { signal }) })
  } catch (error) {
    // 取消不是 provider 失败：原样抛 AbortError，让 loop 记 cancelled。
    if (signal?.aborted === true) throw abortError()
    if (error instanceof LlmProviderError) {
      throw new LlmError(
        'LLM_PROVIDER_FAILED',
        `provider "${route.provider}" model capability lookup failed: ${error.message}`,
        { code: error.code, message: error.message },
      )
    }
    throw providerFailure(route, error)
  }
  if (resolved === undefined) return undefined
  throwIfAborted(signal)
  const issue = modelCatalogError([resolved], 'resolved model')
  if (issue !== undefined) {
    throw new LlmError(
      'LLM_PROVIDER_FAILED',
      `provider "${route.provider}" returned invalid model capability: ${issue}`,
      { code: 'PROVIDER_ERROR', message: issue },
    )
  }
  if (resolved.id !== route.model) {
    const message = `resolved model "${resolved.id}" for requested model "${route.model}"`
    throw new LlmError(
      'LLM_PROVIDER_FAILED',
      `provider "${route.provider}" returned ${message}`,
      { code: 'PROVIDER_ERROR', message },
    )
  }
  return normalizeModel(resolved)
}

/**
 * 校验调用参数并组装成一份可直接用于调用的参数。
 *
 * 控制参数本身先校验：`reasoningEffort` 给出时必须非空，`maxTokens`
 * 给出时必须是正整数，`temperature` 给出时必须在 [0,2] 内，`stop` 给出时
 * 必须是非空数组且每个元素非空，否则抛 `LLM_INVALID_CALL_CONFIG`。
 *
 * 模型能力来自适配器：先 `await` 能力钩子的返回值，拿它做 `maxTokens` 上限与
 * `reasoningEfforts` 校验，完全不读发现缓存。适配器没有钩子或返回 undefined 时
 * 按「模型未列出」处理：controls 原样返回，不做模型级校验；provider 配置默认值
 * 仍然生效。
 *
 * 合并顺序：`maxTokens` 是显式 controls > 模型 `maxOutputTokens` > provider
 * 配置默认值；`reasoningEffort` 与 `temperature` 是显式 controls > provider
 * 配置默认值。`stop` 不参与分层合并：只有显式 controls 提供，provider 配置
 * 与模型能力都不补默认值，数组会被复制并冻结。模型已解析时：声明的推理力度
 * 必须命中，`maxOutputTokens` 是硬上限并拒绝超限值。全部缺席的值保持
 * undefined，不猜默认。
 * @param input - route、controls、signal、provider 配置与能力钩子。
 * @returns 冻结的调用参数。
 */
export async function prepareCallConfig(input: {
  route: ModelRoute
  controls?: LlmCallControls
  signal?: AbortSignal
  config: LlmProviderConfig
  resolveModel?: LlmModelResolver
}): Promise<LlmPreparedCall> {
  const { route, controls, signal } = input
  assertValidControls(controls)
  throwIfAborted(signal)
  const defaults = input.config
  const model = await resolveCallModel(route, input.config, input.resolveModel, signal)
  const callRoute: ModelRoute = Object.freeze({
    provider: route.provider,
    model: route.model,
  })
  // stop 只来自显式 controls；复制一份并冻结，避免与调用方共享可变数组。
  const stop = controls?.stop === undefined ? undefined : Object.freeze([...controls.stop])
  // 显式值先于 provider 默认值；两者都没有时才落到模型能力。
  const effort = controls?.reasoningEffort ?? defaults?.reasoningEffort
  const temperature = controls?.temperature ?? defaults?.temperature
  const requestedMaxTokens = controls?.maxTokens ?? defaults?.maxTokens
  if (model === undefined) {
    return Object.freeze({
      route: callRoute,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      ...(requestedMaxTokens === undefined ? {} : { maxTokens: requestedMaxTokens }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(stop === undefined ? {} : { stop }),
    })
  }
  const efforts = model.reasoningEfforts
  if (effort !== undefined && efforts !== undefined && efforts.length > 0) {
    if (!efforts.some((candidate) => candidate.id === effort)) {
      const available = efforts.map((candidate) => candidate.id).join(', ')
      throw new LlmError(
        'LLM_INVALID_CALL_CONFIG',
        `invalid call config: reasoningEffort "${effort}" is not available for model "${route.model}"; available: ${available}`,
      )
    }
  }
  // maxTokens 按 DSH 顺序：显式 > 模型上限 > provider 默认。
  const explicitMaxTokens = controls?.maxTokens
  let maxTokens: number | undefined
  if (explicitMaxTokens !== undefined) {
    if (model.maxOutputTokens !== undefined && explicitMaxTokens > model.maxOutputTokens) {
      throw new LlmError(
        'LLM_INVALID_CALL_CONFIG',
        `invalid call config: maxTokens ${explicitMaxTokens} exceeds maxOutputTokens ${model.maxOutputTokens} of model "${route.model}"`,
      )
    }
    maxTokens = explicitMaxTokens
  } else if (model.maxOutputTokens !== undefined) {
    maxTokens = model.maxOutputTokens
  } else {
    maxTokens = defaults?.maxTokens
  }
  return Object.freeze({
    route: callRoute,
    model,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(stop === undefined ? {} : { stop }),
  })
}
