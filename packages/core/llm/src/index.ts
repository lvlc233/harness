/**
 * LLM service（`ctx.llm`）：拥有 provider 工厂注册表与端点发现缓存，按 route
 * 选择 provider，校验请求与调用参数后原样转发事件流，或把事件流聚合成一条
 * 完整回复。
 *
 * 模型目录只有一个来源：`refreshModels()` 向 provider 端点发现，成功后缓存。
 * 注册表不在描述或配置里存任何模型清单，未刷新时目录就是空数组；刷新失败
 * 保留上一次成功的列表并记录 `catalogError`。`prepareCall()` 不读这份缓存：
 * 调用能力仍由适配器的 `resolveModel` 钩子当场回答。
 *
 * 本模块不持有任何模型连接，也不发 HTTP：provider 由外部注册，连接细节留在
 * provider 自己的闭包里。形状词汇在 `types.ts`。
 *
 * @module @new-harness/llm
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import { LlmError, LlmProviderError } from './types.ts'
import type {
  ChatReply,
  ChatRequest,
  FinishReason,
  LlmAttemptReport,
  LlmCallControls,
  LlmCallOptions,
  LlmModelInfo,
  LlmPreparedCall,
  LlmProvider,
  LlmProviderBuilder,
  LlmProviderConfig,
  LlmProviderDescriptor,
  LlmProviderFailureCode,
  LlmProviderInfo,
  LlmRetryPolicy,
  LlmUsage,
  ModelRoute,
  ProviderFactory,
  ProviderId,
  ResolvedChatRequest,
  StreamEvent,
  ToolCall,
} from './types.ts'
import { EMPTY_CATALOG, modelCatalogError, normalizeModel } from './catalog.ts'
import { MISSING_TERMINAL, abortedEvent, failureEvent, isAbort, providerFailure } from './failure.ts'
import {
  AttemptGate,
  RETRYABLE_FAILURES,
  abortError,
  attemptReport,
  backoffDelayMs,
  chainOf,
  throwIfAborted,
} from './policy.ts'
import type { AttemptOutcome, AttemptTiming, CallTrace } from './policy.ts'
import { prepareCallConfig } from './prepare.ts'
import { EMPTY_CONFIG, configError, descriptorError, normalizeConfig, normalizeDescriptor } from './provider.ts'
import type { ProviderRegistration } from './provider.ts'
import { assertValidRequest, copyData, freezeData } from './request.ts'

export * from './types.ts'
export { filePlaceholderText, imagePlaceholderText, inlineImageData } from './content.ts'
export { assistantMessage, systemMessage, toolResultMessage, userMessage } from './message.ts'
export { configError } from './provider.ts'

/**
 * 挂载为 `ctx.llm` 的 provider 注册表，同时持有端点发现缓存与配置状态。
 *
 * provider 由外部注册；同一 provider 后注册者覆盖先注册者。注册绑定在
 * 调用方 fiber 上，fiber 销毁时对应注册一并移除。目录只能由 `refreshModels()`
 * 填充：挂载时为空，`configure()` 清空。
 */
export class LlmRegistry extends Service {
  private registrations = new Map<ProviderId, ProviderRegistration>()

  /**
   * 在本 context 上提供 `llm` service。
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  /**
   * 注册一个 provider；返回注销函数。同一 provider 重复注册时后者覆盖。
   *
   * 注销只移除本次注册的那个工厂：若它已被后来的注册覆盖，
   * 注销不会回滚到被覆盖的旧工厂。
   * @param provider - provider 身份；与 `route.provider` 对应。
   * @param factory - 为一次调用构建 provider。
   * @returns 注销函数；重复调用无副作用。
   */
  register(provider: ProviderId, factory: ProviderFactory): () => void {
    // 用独立对象做身份，避免同一个工厂函数注册两次时互相误删。
    const registration: ProviderRegistration = {
      factory,
      config: EMPTY_CONFIG,
      catalog: EMPTY_CATALOG,
      gate: this.createGate(),
    }
    return this.install(provider, registration)
  }

  /**
   * 按静态描述挂载 provider；返回注销函数。
   *
   * 描述先做结构校验，非法时同步抛 `LLM_INVALID_REQUEST` 并点名字段；
   * 同一 id 后挂载者覆盖先挂载者。给出 `config` 时按与 `configure()`
   * 相同的规则校验：合法则立即生效，非法只记录 error、不抛错。
   * 发现缓存挂载时为空：需要目录的调用方随后自己调 `refreshModels()`。
   * @param descriptor - provider 的静态描述（身份、环境变量名、能力与发现钩子）。
   * @param build - 每次调用构建 provider 的构建器。
   * @param config - 可选的初始配置；省略时视为已配置。
   * @returns 注销函数；只摘掉本次挂载，重复调用无副作用。
   */
  mountProvider(
    descriptor: LlmProviderDescriptor,
    build: LlmProviderBuilder,
    config?: LlmProviderConfig,
  ): () => void {
    const issue = descriptorError(descriptor)
    if (issue !== undefined) {
      throw new LlmError('LLM_INVALID_REQUEST', `invalid provider descriptor: ${issue}`)
    }
    if (typeof build !== 'function') {
      throw new LlmError(
        'LLM_INVALID_REQUEST',
        'invalid provider descriptor: build must be a function',
      )
    }
    const normalized = normalizeDescriptor(descriptor)
    const registration: ProviderRegistration = {
      builder: build,
      descriptor: normalized,
      config: EMPTY_CONFIG,
      catalog: EMPTY_CATALOG,
      gate: this.createGate(),
    }
    if (config !== undefined) {
      const problem = configError(config)
      if (problem === undefined) {
        registration.config = normalizeConfig(config)
        registration.gate.setLimits(registration.config.policy?.limits)
      } else {
        registration.configError = `invalid provider config: ${problem}`
      }
    }
    return this.install(descriptor.id, registration)
  }

  /**
   * 更新一个已注册 provider 的配置，并返回它更新后的视图。
   *
   * 配置非法时不抛错，而是把原因记进 `error` 并把 `configured` 置为 false；
   * 该 provider 在重新配置成功前不可用，其它 provider 不受影响。
   * 合法时替换配置、清掉 error。无论成败，这次调用都清空发现缓存
   * （`models` 变空数组、`catalogError` 清掉）：端点可能已经换了。
   * provider 不存在时抛 `LLM_NO_PROVIDER`。
   * @param provider - 已注册的 provider 身份。
   * @param config - 新配置；只含 baseURL、密钥环境变量名与生成参数默认值。
   * @returns 该 provider 更新后的视图。
   */
  configure(provider: ProviderId, config: LlmProviderConfig): LlmProviderInfo {
    const registration = this.registrations.get(provider)
    if (registration === undefined) {
      throw new LlmError('LLM_NO_PROVIDER', `no llm provider registered for "${provider}"`)
    }
    registration.catalog = EMPTY_CATALOG
    const problem = configError(config)
    if (problem !== undefined) {
      registration.configError = `invalid provider config: ${problem}`
      return this.describe(provider)
    }
    registration.config = normalizeConfig(config)
    registration.configError = undefined
    registration.gate.setLimits(registration.config.policy?.limits)
    return this.describe(provider)
  }

  /**
   * 列出全部已注册 provider 的视图，按首次注册顺序。
   *
   * 每项包含静态描述、发现缓存与配置状态；不含任何密钥，只含密钥所在的
   * 环境变量名。`models` 只有 `refreshModels()` 成功后才非空。
   * @returns 冻结的 provider 视图列表。
   */
  listProviders(): readonly LlmProviderInfo[] {
    return Object.freeze(
      [...this.registrations.keys()].map((provider) => this.describe(provider)),
    )
  }

  /**
   * 列出发现缓存里的模型目录。
   *
   * 给定 provider 时返回它自己的缓存；provider 不存在时抛
   * `LLM_NO_PROVIDER`。不给定 provider 时按注册顺序串起全部缓存，
   * 同 id 只保留首次出现的那个。没有刷新过的 provider 贡献空列表。
   * @param provider - 可选的 provider 身份。
   * @returns 冻结的模型元数据列表。
   */
  listModels(provider?: ProviderId): readonly LlmModelInfo[] {
    if (provider !== undefined) {
      const registration = this.registrations.get(provider)
      if (registration === undefined) {
        throw new LlmError('LLM_NO_PROVIDER', `no llm provider registered for "${provider}"`)
      }
      return registration.catalog.models
    }
    const merged: LlmModelInfo[] = []
    const seen = new Set<string>()
    for (const registration of this.registrations.values()) {
      for (const model of registration.catalog.models) {
        if (seen.has(model.id)) continue
        seen.add(model.id)
        merged.push(model)
      }
    }
    return Object.freeze(merged)
  }

  /**
   * 向 provider 端点刷新模型目录，并写入发现缓存。
   *
   * 这是目录的唯一来源：探测由描述里的 `probeModels` 完成。未注册的 provider
   * 抛 `LLM_NO_PROVIDER`，描述里没有探测函数的抛 `LLM_DISCOVERY_UNSUPPORTED`，
   * 配置已被判为失败时抛 `LLM_PROVIDER_CONFIG`——这三种前置失败不改动缓存。
   * 探测抛出的错误统一转成 `LLM_PROVIDER_FAILED` 并在 `failure` 里带上分类码；
   * 结果结构校验不过同样按 provider 失败处理，不做部分采纳。探测失败时缓存
   * 保留上一次成功的列表，并把原因写进 `catalogError`；成功时替换列表、
   * 清掉 `catalogError`。
   * @param provider - 要刷新的 provider 身份。
   * @param options - 可选的取消信号；已取消时直接抛 `AbortError`，不调用探测。
   * @returns 冻结的模型元数据列表；端点返回空列表时就是空数组。
   */
  async refreshModels(
    provider: ProviderId,
    options?: { signal?: AbortSignal },
  ): Promise<readonly LlmModelInfo[]> {
    const registration = this.registrations.get(provider)
    if (registration === undefined) {
      throw new LlmError('LLM_NO_PROVIDER', `no llm provider registered for "${provider}"`)
    }
    const probe = registration.descriptor?.probeModels
    if (probe === undefined) {
      throw new LlmError(
        'LLM_DISCOVERY_UNSUPPORTED',
        `provider "${provider}" does not support model discovery`,
      )
    }
    if (registration.configError !== undefined) {
      throw new LlmError(
        'LLM_PROVIDER_CONFIG',
        `provider "${provider}" is not configured: ${registration.configError}`,
      )
    }
    throwIfAborted(options?.signal)
    let discovered: readonly LlmModelInfo[]
    try {
      discovered = await probe({ route: { provider }, config: registration.config })
    } catch (error) {
      // 取消不是发现失败：原样抛 AbortError，缓存保持刷新前的样子。
      if (isAbort(error, options?.signal)) throw abortError()
      const failure = error instanceof LlmProviderError
        ? new LlmError(
          'LLM_PROVIDER_FAILED',
          `provider "${provider}" model discovery failed: ${error.message}`,
          { code: error.code, message: error.message },
        )
        : providerFailure({ provider, model: '' }, error)
      registration.catalog = Object.freeze({
        models: registration.catalog.models,
        error: failure.message,
      })
      throw failure
    }
    const issue = modelCatalogError(discovered, 'discovered models')
    if (issue !== undefined) {
      const failure = new LlmError(
        'LLM_PROVIDER_FAILED',
        `provider "${provider}" returned an invalid model catalog: ${issue}`,
        { code: 'PROVIDER_ERROR', message: issue },
      )
      registration.catalog = Object.freeze({
        models: registration.catalog.models,
        error: failure.message,
      })
      throw failure
    }
    throwIfAborted(options?.signal)
    const models = Object.freeze(discovered.map((model) => normalizeModel(model)))
    registration.catalog = Object.freeze({ models })
    return models
  }

  /**
   * 在 route 所属 provider 的发现缓存里按模型 id 查找。
   *
   * provider 未注册、从未刷新过、或模型不在缓存里时返回 undefined，不抛错：
   * 目录是元数据，不是白名单。`prepareCall()` 不走这里——调用能力由适配器的
   * `resolveModel` 钩子现场回答。
   * @param route - 要解析的 route。
   * @returns 命中的模型元数据，或 undefined。
   */
  resolveModel(route: ModelRoute): LlmModelInfo | undefined {
    const registration = this.registrations.get(route.provider)
    return registration?.catalog.models.find((model) => model.id === route.model)
  }

  /**
   * 校验调用参数并组装成一份可直接用于调用的参数。
   *
   * 控制参数本身先校验：`reasoningEffort` 给出时必须非空，`maxTokens`
   * 给出时必须是正整数，`temperature` 给出时必须在 [0,2] 内，`stop` 给出时
   * 必须是非空数组且每个元素非空，否则抛 `LLM_INVALID_CALL_CONFIG`。
   *
   * 模型能力来自适配器：先 `await` 描述里 `resolveModel` 钩子的返回值，
   * 拿它做 `maxTokens` 上限与 `reasoningEfforts` 校验，完全不读发现缓存。
   * 适配器没有钩子或返回 undefined 时按「模型未列出」处理：controls
   * 原样返回，不做模型级校验；provider 配置默认值仍然生效。
   *
   * 合并顺序：`maxTokens` 是显式 controls > 模型 `maxOutputTokens` > provider
   * 配置默认值；`reasoningEffort` 与 `temperature` 是显式 controls > provider
   * 配置默认值。`stop` 不参与分层合并：只有显式 controls 提供，provider 配置
   * 与模型能力都不补默认值，数组会被复制并冻结。模型已解析时：声明的推理力度
   * 必须命中，`maxOutputTokens` 是硬上限并拒绝超限值。全部缺席的值保持
   * undefined，不猜默认。
   * @param route - 本次要调用的 route。
   * @param controls - 可选的调用控制参数。
   * @param signal - 可选的取消信号；能力查询与调用都可被取消。
   * @returns 冻结的调用参数。
   */
  async prepareCall(route: ModelRoute, controls?: LlmCallControls, signal?: AbortSignal): Promise<LlmPreparedCall> {
    const registration = this.registrations.get(route.provider)
    return await prepareCallConfig({
      route,
      controls,
      signal,
      config: registration?.config ?? EMPTY_CONFIG,
      resolveModel: registration?.descriptor?.resolveModel,
    })
  }

  /**
   * 是否已有该 route 可用的 provider。
   *
   * 只按 `route.provider` 判断：已注册且配置没有失败才算可用；
   * `route.model` 由 provider 工厂自己解释。`register()` 注册的 provider
   * 没有配置面，始终算可用。
   * @param route - 待检查的 route。
   * @returns 该 provider 已注册且可用时为 true。
   */
  has(route: ModelRoute): boolean {
    const registration = this.registrations.get(route.provider)
    return registration !== undefined && registration.configError === undefined
  }

  /**
   * 校验并流式调用。
   *
   * 校验与主 provider 查找在调用时同步完成，失败直接抛错（调用方错误）；provider
   * 已注册但配置失败时抛 `LLM_PROVIDER_CONFIG`（不是 `LLM_NO_PROVIDER`）。返回的
   * 流一旦开始被迭代，就必然以且仅以一个终止事件结束：策略引擎按
   * `[主 provider, ...fallback]` 依次尝试，同一目标内按重试策略重试，全部失败时
   * 用最后一次失败收尾。provider 失败不会抛给调用方。
   * @param request - 对话请求；进入 provider 前会被深拷贝并冻结。
   * @param options - 可选的取消信号与每次 attempt 的报告回调。
   * @returns 事件流，以恰好一条终止事件结束。
   */
  stream(request: ChatRequest, options?: LlmCallOptions): AsyncIterable<StreamEvent> {
    return this.run(this.prepareRequest(request), options)
  }

  /**
   * 转发一个图片已解析的请求。
   *
   * 只由请求组装层调用；公共入口 `stream()` 不接受内联图片。策略、attempt 报告
   * 与终止事件保证都与 `stream()` 相同。
   * @param request - 图片已解析的请求；进入 provider 前会被深拷贝并冻结。
   * @param options - 可选的取消信号与每次 attempt 的报告回调。
   * @returns 事件流，以恰好一条终止事件结束。
   */
  streamResolved(
    request: ResolvedChatRequest,
    options?: LlmCallOptions,
  ): AsyncIterable<StreamEvent> {
    return this.run(
      this.prepareRequest(request as unknown as ChatRequest, true),
      options,
    )
  }

  /**
   * 校验并聚合流，返回完整回复。
   *
   * 正文取全部 `text-delta` 的拼接，工具调用与结束原因取自终止事件；
   * 终止事件是 `error` 或 `aborted` 时抛 `LLM_PROVIDER_FAILED`，并在
   * `failure` 里带上终止事件的码与说明；消息同时给出尝试过的 route 链，
   * 上层不需要解析错误文本。
   * @param request - 对话请求；进入 provider 前会被深拷贝并冻结。
   * @param options - 可选的取消信号与每次 attempt 的报告回调。
   * @returns 聚合后的回复。
   */
  async call(request: ChatRequest, options?: LlmCallOptions): Promise<ChatReply> {
    const frozen = this.prepareRequest(request)
    const trace: CallTrace = { tried: [] }
    const parts: string[] = []
    const toolCalls: ToolCall[] = []
    let finishReason: FinishReason | undefined
    let usage: LlmUsage | undefined

    for await (const event of this.run(frozen, options, trace)) {
      if (event.type === 'text-delta') parts.push(event.text)
      else if (event.type === 'tool-call') {
        toolCalls.push({ callId: event.callId, name: event.name, arguments: event.arguments })
      } else if (event.type === 'image') {
        // 聚合回复只有文本与工具调用：图片不属于 ChatReply，需要图片的调用方
        // 必须消费 `stream()`，由 loop 把字节存成附件引用。
      } else if (event.type === 'done') {
        finishReason = event.finishReason
        usage = event.usage
      } else {
        const detail = event.type === 'aborted' ? 'cancelled' : 'failed'
        throw new LlmError(
          'LLM_PROVIDER_FAILED',
          `llm call ${detail} (tried ${trace.tried.join(' → ')}): ${event.code}: ${event.message}`,
          { code: event.code, message: event.message },
        )
      }
    }

    // run() 保证必然以一条终止事件收尾，因此这里只是类型收窄的兜底。
    if (finishReason === undefined) {
      throw new LlmError('LLM_PROVIDER_FAILED', 'provider stream ended without a done event')
    }
    return {
      text: parts.join(''),
      toolCalls,
      finishReason,
      ...(usage === undefined ? {} : { usage }),
    }
  }

  /** 安装一条注册记录并绑定到当前 fiber；返回只摘自己的注销函数。 */
  private install(provider: ProviderId, registration: ProviderRegistration): () => void {
    const dispose = this.ctx.effect(() => {
      this.registrations.set(provider, registration)
      return () => {
        if (this.registrations.get(provider) === registration) this.registrations.delete(provider)
      }
    }, `llm.register(${provider})`)
    return () => {
      void dispose()
    }
  }

  /** 把一条注册记录读成对外的 provider 视图。 */
  private describe(provider: ProviderId): LlmProviderInfo {
    const registration = this.registrations.get(provider)
    if (registration === undefined) {
      throw new LlmError('LLM_NO_PROVIDER', `no llm provider registered for "${provider}"`)
    }
    const descriptor = registration.descriptor
    return Object.freeze({
      id: provider,
      ...(descriptor?.label === undefined ? {} : { label: descriptor.label }),
      ...(descriptor?.settingsKey === undefined ? {} : { settingsKey: descriptor.settingsKey }),
      ...(descriptor?.defaultBaseURL === undefined
        ? {}
        : { defaultBaseURL: descriptor.defaultBaseURL }),
      ...(descriptor?.baseURLEnv === undefined ? {} : { baseURLEnv: [...descriptor.baseURLEnv] }),
      ...(descriptor?.apiKeyEnv === undefined ? {} : { apiKeyEnv: [...descriptor.apiKeyEnv] }),
      models: registration.catalog.models,
      configured: registration.configError === undefined,
      ...(registration.configError === undefined ? {} : { error: registration.configError }),
      ...(registration.catalog.error === undefined
        ? {}
        : { catalogError: registration.catalog.error }),
      ...(registration.config.policy === undefined
        ? {}
        : { policy: registration.config.policy }),
    })
  }

  /**
   * 校验、拷贝并冻结请求，再确认主 provider 可用。
   *
   * 调用方错误（请求不合法、主 provider 未注册或配置失败）在这里同步抛出；
   * provider 运行期的失败不经过这里。
   * @param request - 待处理的请求。
   * @param resolved - 是否按「图片已解析」的边界校验。
   * @returns 冻结后的请求副本。
   */
  private prepareRequest(request: ChatRequest, resolved = false): ChatRequest {
    assertValidRequest(request, resolved)
    const frozen = freezeData(copyData(request))
    this.assertCallable(frozen.route)
    return frozen
  }

  /**
   * 确认请求命中的主 provider 存在且配置有效。
   * @param route - 请求里的 route。
   */
  private assertCallable(route: ModelRoute): void {
    const registration = this.registrations.get(route.provider)
    if (registration === undefined) {
      throw new LlmError('LLM_NO_PROVIDER', `no llm provider registered for "${route.provider}"`)
    }
    if (registration.configError !== undefined) {
      throw new LlmError(
        'LLM_PROVIDER_CONFIG',
        `provider "${route.provider}" is not configured: ${registration.configError}`,
      )
    }
  }

  /**
   * 按链位构建本次 attempt 的 provider。
   * @param route - 本次 attempt 的 route。
   * @param registration - 该 provider 的注册记录。
   * @returns 为这次 attempt 服务的 provider。
   */
  private build(route: ModelRoute, registration: ProviderRegistration): LlmProvider {
    if (registration.builder !== undefined) {
      return registration.builder({ route, config: registration.config })
    }
    // register 路径一定有工厂，mountProvider 路径一定有构建器。
    return registration.factory!(route)
  }

  /**
   * 策略引擎：把一次逻辑调用展开成按链位与重试策略组织的 attempt 序列。
   *
   * 链位顺序是先主 provider、再主 provider 策略里声明的 fallback；每个链位用
   * 自己的重试与限流配置。只有 `RATE_LIMIT` 与 `PROVIDER_ERROR` 重试；已经向
   * 调用方产出过事件的 attempt 不再重试或切换。取消立即收尾，不重试、不切换。
   * @param request - 已冻结的请求。
   * @param options - 可选的取消信号与 attempt 报告回调。
   * @param trace - 可选的链位摘要；只有 `call()` 传它来组装失败消息。
   * @returns 事件流，以恰好一条终止事件结束。
   */
  private async *run(
    request: ChatRequest,
    options?: LlmCallOptions,
    trace?: CallTrace,
  ): AsyncGenerator<StreamEvent> {
    const signal = options?.signal
    const primary = this.registrations.get(request.route.provider)
    // prepareRequest() 已确认主 provider 存在；这里只防同步窗口内被注销。
    if (primary === undefined) {
      yield MISSING_TERMINAL
      return
    }
    let attempt = 0
    let last: { readonly code: LlmProviderFailureCode; readonly message: string } | undefined
    let lastTerminal: StreamEvent | undefined

    for (const target of chainOf(request.route, primary.config.policy)) {
      const route: ModelRoute = Object.freeze({
        provider: target.provider,
        model: target.model,
      })
      trace?.tried.push(`${target.provider}/${target.model}`)
      const registration = this.registrations.get(target.provider)
      // 未注册或配置失败的链位直接算一次失败，继续下一个目标。
      if (registration === undefined) {
        last = {
          code: 'PROVIDER_ERROR',
          message: `no llm provider registered for "${target.provider}"`,
        }
        lastTerminal = undefined
        continue
      }
      if (registration.configError !== undefined) {
        last = {
          code: 'PROVIDER_ERROR',
          message: `provider "${target.provider}" is not configured: ${registration.configError}`,
        }
        lastTerminal = undefined
        continue
      }
      // [new review] 没写 policy 就只跑一次：重试引擎存在但默认不生效，
      // 建连超时又是 provider 里隐式的运行时默认值。见 docs/待决策.md 第 16 节。
      const retry = registration.config.policy?.retry
      const tries = retry?.attempts ?? 1
      for (let index = 1; index <= tries; index += 1) {
        if (signal?.aborted === true) {
          yield abortedEvent(route, 'call cancelled')
          return
        }
        let release: () => void
        try {
          release = await registration.gate.acquire(signal)
        } catch {
          // 排队等配额时被取消：这次逻辑调用以 aborted 收尾。
          yield abortedEvent(route, 'call cancelled')
          return
        }
        let outcome: AttemptOutcome | undefined
        try {
          let provider: LlmProvider | undefined
          try {
            provider = this.build(route, registration)
          } catch (error) {
            // 构建失败没有真实 provider 调用，不产生 attempt 报告。
            outcome = this.failureOutcome(route, error, signal, false)
          }
          if (provider !== undefined) {
            attempt += 1
            const targetRequest = route.provider === request.route.provider
              && route.model === request.route.model
              ? request
              : Object.freeze({ ...request, route })
            const result = yield * this.invoke(provider, targetRequest, route, signal)
            outcome = result
            await this.notify(options, attemptReport(attempt, target, result))
          }
        } finally {
          release()
        }
        if (outcome === undefined) return
        if (outcome.outcome === 'completed') {
          yield outcome.terminal
          return
        }
        if (outcome.outcome === 'cancelled') {
          yield outcome.terminal
          return
        }
        last = outcome.failure
        lastTerminal = outcome.terminal
        // 已经产出事件的失败不重试、不切换：重复输出或拼接两条流都会骗到调用方。
        if (outcome.visible) {
          yield outcome.terminal
          return
        }
        if (!RETRYABLE_FAILURES.has(outcome.failure.code) || index >= tries) break
        const waited = await this.backoff(
          retry,
          index,
          outcome.failure.code,
          outcome.retryAfterMs,
          signal,
        )
        if (!waited) {
          yield abortedEvent(route, 'call cancelled')
          return
        }
      }
    }
    if (last === undefined) {
      yield MISSING_TERMINAL
      return
    }
    // 保留最后一次失败的原始终止事件（它可能带 usage）；合成的错误没有。
    yield lastTerminal ?? Object.freeze({
      type: 'error' as const,
      code: last.code,
      message: last.message,
    })
  }

  /**
   * 消费一次真实 provider 调用。
   *
   * 非终止事件按到达顺序转发；终止事件只作为返回值交给策略引擎，由它决定
   * 重试、切换链位还是转发。provider 抛错或缺少终止事件时同样折算成结局。
   * 计时用注册表可注入的 `now()`：进入本次尝试时记起点，第一个非终止事件与
   * 终止事件各取一次差值；没有事件的尝试只报 `durationMs`。
   * @param provider - 本次 attempt 的 provider。
   * @param request - 已冻结、route 已换成目标链位的请求。
   * @param route - 本次 attempt 的 route。
   * @param signal - 调用方的取消信号。
   * @returns 本次 attempt 的结局；终止事件不在这里转发。
   */
  private async *invoke(
    provider: LlmProvider,
    request: ChatRequest,
    route: ModelRoute,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<StreamEvent, AttemptOutcome> {
    const startedAt = this.now()
    let firstTokenMs: number | undefined
    /** 读取截至当前的实测耗时；整数毫秒，时钟倒退时夹到 0。 */
    const timing = (): AttemptTiming => ({
      durationMs: Math.max(0, Math.round(this.now() - startedAt)),
      ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
    })
    let visible = false
    try {
      for await (const event of provider.stream(request, signal)) {
        if (event.type === 'done') return { outcome: 'completed', terminal: event, visible, timing: timing() }
        if (event.type === 'error') {
          return {
            outcome: 'failed',
            failure: { code: event.code, message: event.message },
            terminal: event,
            visible,
            timing: timing(),
          }
        }
        if (event.type === 'aborted') {
          return { outcome: 'cancelled', terminal: event, visible, timing: timing() }
        }
        if (!visible) firstTokenMs = Math.max(0, Math.round(this.now() - startedAt))
        visible = true
        yield event
      }
    } catch (error) {
      return this.failureOutcome(route, error, signal, visible, timing())
    }
    // provider 正常结束却没有终止事件：按 provider 失败处理，交给策略决定重试。
    return {
      outcome: 'failed',
      failure: { code: 'PROVIDER_ERROR', message: MISSING_TERMINAL.message },
      terminal: MISSING_TERMINAL,
      visible,
      timing: timing(),
    }
  }

  /**
   * 把一个抛出的错误翻译成 attempt 的取消或失败结局。
   * @param route - 本次 attempt 的 route，用于消息里的 provider 名。
   * @param error - provider 或构建器抛出的错误。
   * @param signal - 调用方的取消信号。
   * @param visible - 该 attempt 是否已经产出过事件。
   * @param timing - 实测耗时；构建 provider 就失败、从未发起真实调用时省略。
   * @returns 取消或失败结局。
   */
  private failureOutcome(
    route: ModelRoute,
    error: unknown,
    signal: AbortSignal | undefined,
    visible: boolean,
    timing?: AttemptTiming,
  ): AttemptOutcome {
    const event = failureEvent(route, error, signal)
    const measured = timing === undefined ? {} : { timing }
    if (event.type === 'aborted') {
      return { outcome: 'cancelled', terminal: event, visible, ...measured }
    }
    return {
      outcome: 'failed',
      failure: { code: event.code, message: event.message },
      terminal: event,
      visible,
      ...measured,
      ...(error instanceof LlmProviderError && error.retryAfterMs !== undefined
        ? { retryAfterMs: error.retryAfterMs }
        : {}),
    }
  }

  /**
   * 计算并等待一次重试退避。
   *
   * 指数部分为 `baseDelayMs * 2^(index-1)`，受 `maxDelayMs` 上限约束；
   * `RATE_LIMIT` 且 provider 给出 `retryAfterMs` 时取两者较大值，退避上限不
   * 截断这段时限。等待可被调用方的信号取消。
   * @param policy - 该目标的重试策略。
   * @param index - 已经失败的尝试序号（从 1 开始）。
   * @param code - 这次失败的失败码。
   * @param retryAfterMs - provider 要求的等待毫秒；没有时 undefined。
   * @param signal - 调用方的取消信号。
   * @returns 等待完成时为 true；被取消时为 false。
   */
  private async backoff(
    policy: LlmRetryPolicy | undefined,
    index: number,
    code: LlmProviderFailureCode,
    retryAfterMs: number | undefined,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const delay = backoffDelayMs(index, policy, code, retryAfterMs)
    try {
      await this.wait(delay, signal)
      return true
    } catch {
      return false
    }
  }

  /**
   * 交付一条 attempt 报告；调用方等它完成。
   *
   * 回调的异常不再被吞掉：调用方用它写已提交事件，写不进去意味着这次调用的记录
   * 没有落盘，把它当作没发生会把失败藏起来。
   * @param options - 调用选项。
   * @param report - 本次 attempt 的报告。
   */
  private async notify(options: LlmCallOptions | undefined, report: LlmAttemptReport): Promise<void> {
    const callback = options?.onAttempt
    if (callback === undefined) return
    await callback(report)
  }

  /**
   * 为一个 provider 创建限流配额；时钟与等待共用本注册表的实现。
   * @returns 新的配额对象。
   */
  private createGate(): AttemptGate {
    return new AttemptGate(() => this.now(), (ms, signal) => this.wait(ms, signal))
  }

  /**
   * 读取当前时间；限流滑动窗口用它推进。
   *
   * 测试子类可以覆盖它注入假时钟，不需要真的等满 60 秒。
   * @returns 当前时间戳（毫秒）。
   */
  protected now(): number {
    return Date.now()
  }

  /**
   * 等待若干毫秒；重试退避与限流排队共用。
   *
   * 测试子类可以覆盖它避免真实等待；覆盖时仍需遵守信号取消语义。
   * @param ms - 等待毫秒数。
   * @param signal - 调用方的取消信号；中止时以 `AbortError` 拒绝。
   * @returns 等待完成的 Promise。
   */
  protected wait(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(abortError())
        return
      }
      const onAbort = (): void => {
        clearTimeout(timer)
        reject(abortError())
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `LlmRegistry` service 提供的 provider 注册表。 */
    llm: LlmRegistry
  }
}

export default LlmRegistry
