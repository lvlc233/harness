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
  FileBlock,
  FinishReason,
  ImageBlock,
  LlmAttemptReport,
  LlmCallControls,
  LlmCallOptions,
  LlmFailureCode,
  LlmLimitPolicy,
  LlmModelInfo,
  LlmModelProbe,
  LlmModelResolver,
  LlmPreparedCall,
  LlmProvider,
  LlmProviderBuilder,
  LlmProviderConfig,
  LlmProviderDescriptor,
  LlmProviderFailureCode,
  LlmProviderInfo,
  LlmProviderPolicy,
  LlmRetryPolicy,
  LlmUsage,
  ModelRoute,
  ProviderFactory,
  ProviderId,
  ResolvedChatRequest,
  ResolvedImageBlock,
  StreamEvent,
  ToolCall,
} from './types.ts'

export * from './types.ts'

/**
 * 递归复制普通 JSON 数据（数组与普通对象逐层复制）；遇到 `Date`、`Map`、
 * `Set`、类实例等非普通对象时按路径抛错，而不是把它们复制成 `{}`。
 *
 * @param value - 待复制的值。
 * @param path - 该值在请求中的位置，从 `'request'` 起，用于错误消息。
 * @returns 与输入同形、与输入不共享引用的深拷贝。
 */
function copyData<T>(value: T, path: string = 'request'): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item: unknown, index: number) => copyData(item, `${path}[${index}]`)) as T
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    const name: unknown = (prototype as { constructor?: { name?: unknown } }).constructor?.name
    const label = typeof name === 'string' && name !== '' ? name : 'object'
    throw new LlmError(
      'LLM_INVALID_REQUEST',
      `${path} is a ${label}; ChatRequest must be plain JSON data`,
    )
  }
  const copy: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) copy[key] = copyData(item, `${path}.${key}`)
  return copy as T
}

/** 递归冻结普通数据，返回同一份引用。 */
function freezeData<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  for (const item of Object.values(value as Record<string, unknown>)) freezeData(item)
  return Object.freeze(value as object) as T
}

/** 抛出一个带说明的 `LLM_INVALID_REQUEST`。 */
function invalid(reason: string): never {
  throw new LlmError('LLM_INVALID_REQUEST', `invalid chat request: ${reason}`)
}

/** 非空字符串（去掉首尾空白后仍非空）。 */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** 停止序列：非空数组，且每个元素都是非空字符串。 */
function isStopList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => isNonEmptyString(entry))
}

/**
 * 判断一个附件引用是否具备最小形状；只拦明显笔误，不读存储。
 * @param value - 候选引用。
 * @returns 引用的 id/mediaType/sha256 非空且 size 为非负整数时为 true。
 */
function isAttachmentRef(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  const ref = value as { id?: unknown; mediaType?: unknown; size?: unknown; sha256?: unknown }
  return isNonEmptyString(ref.id)
    && isNonEmptyString(ref.mediaType)
    && isNonEmptyString(ref.sha256)
    && typeof ref.size === 'number'
    && Number.isInteger(ref.size)
    && ref.size >= 0
}

/**
 * 判断一个文件引用是否具备最小形状；文件比图片多一个必需的非空展示名。
 * @param value - 候选引用。
 * @returns 引用形状完整且 name 为非空字符串时为 true。
 */
function isFileAttachmentRef(value: unknown): boolean {
  if (!isAttachmentRef(value)) return false
  return isNonEmptyString((value as { name?: unknown }).name)
}

/**
 * 取出一张图片块里的内联字节。
 *
 * 适配器用它把「已解析的图片」和「还没解析的附件引用」在类型上分开：
 * 返回 undefined 表示这块必须由请求组装层先解析，adapter 不应直接发送。
 * @param block - 一条消息里的图片块。
 * @returns MIME 与 base64 字节；块只带附件引用时为 undefined。
 */
export function inlineImageData(
  block: ImageBlock | ResolvedImageBlock,
): { readonly mediaType: string; readonly data: string } | undefined {
  if (!('data' in block)) return undefined
  return { mediaType: block.mediaType, data: block.data }
}

/**
 * 一张图片在不支持图片的角色（`tool`、`assistant` 等）上的确定性占位文本。
 *
 * tool 结果与 assistant 回复的 wire 形状只接受文本，图片不能塞 base64，也不能
 * 被悄悄丢掉：两者都换成同一形状的文本——带附件引用时是 `[image <id>]`，兼容
 * 的内联块没有稳定 id，用 `[image <mediaType>]`。user 消息不走这里，仍按各
 * 适配器的图片块映射发送。
 * @param block - 一条消息里的图片块。
 * @returns 交给模型的占位文本。
 */
export function imagePlaceholderText(block: ImageBlock | ResolvedImageBlock): string {
  return 'attachment' in block ? `[image ${block.attachment.id}]` : `[image ${block.mediaType}]`
}

/**
 * 一份文件块在任意角色上的确定性占位文本。
 *
 * 文件字节不进请求：user 消息由 `buildRequest()` 先换成本函数的文本，其它角色
 * 由适配器换；两处形状一致——带上引用时是 `[file <name>]`，没有展示名时退回
 * `[file <id>]`。这样日志里的引用能重建模型看到的文本。
 * @param block - 一条消息里的文件块。
 * @returns 交给模型的占位文本。
 */
export function filePlaceholderText(block: FileBlock): string {
  const label = isNonEmptyString(block.attachment.name) ? block.attachment.name : block.attachment.id
  return `[file ${label}]`
}

/**
 * 校验一条消息的正文：字符串直接通过，块数组必须非空且每块形状合法。
 *
 * 只拦形状，不判语义：哪种角色能带图、某个端点接不接受图片由适配器决定。
 * @param role - 该消息的角色，用于错误消息。
 * @param content - 待校验的正文。
 */
function assertValidContent(role: string, content: unknown, resolved = false): void {
  if (typeof content === 'string') return
  if (!Array.isArray(content)) {
    invalid(`role="${role}" content must be a string or an array of content blocks`)
  }
  if (content.length === 0) invalid('content blocks must not be empty')
  for (const block of content as readonly Record<string, unknown>[]) {
    if (block?.type === 'text') {
      if (typeof block.text !== 'string') invalid('text blocks require a string text')
      continue
    }
    if (block?.type === 'image') {
      if (resolved) {
        if (isNonEmptyString(block.mediaType) && isNonEmptyString(block.data)) continue
        if (role !== 'user' && isAttachmentRef(block.attachment)) continue
        invalid('resolved image blocks require a non-empty mediaType and base64 data')
      }
      // 公共请求只接受附件引用；内联字节是组装层交给 provider 的边界形状。
      if (isAttachmentRef(block.attachment)) continue
      invalid('image blocks require an attachment reference')
    }
    if (block?.type === 'file') {
      // 文件块只带附件引用；字节永远不进请求，适配器/组装层映射成文本占位。
      if (isFileAttachmentRef(block.attachment)) continue
      invalid('file blocks require a stored file attachment reference')
    }
    invalid(`unsupported content block type "${String(block?.type)}"`)
  }
}

/** 校验请求的最小契约；只拦调用方笔误，不替 provider 判断模型语义。 */
function assertValidRequest(request: ChatRequest, resolved = false): void {
  if (!isNonEmptyString(request.route?.provider)) invalid('route.provider must be a non-empty string')
  if (!isNonEmptyString(request.route?.model)) invalid('route.model must be a non-empty string')
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    invalid('messages must contain at least one message')
  }
  for (const message of request.messages) {
    // 正文必填：字符串或非空内容块数组，形状不对时在到达 provider 前拦下。
    assertValidContent(message.role, message.content, resolved)
    // tool 结果必须能对回某次调用，否则 provider 无法把它接进对话。
    if (message.role === 'tool' && !isNonEmptyString(message.toolCallId)) {
      invalid('role="tool" messages require a non-empty toolCallId')
    }
    if (message.toolCalls !== undefined) {
      if (message.role !== 'assistant') {
        invalid('toolCalls are only valid on role="assistant" messages')
      }
      if (!Array.isArray(message.toolCalls)) invalid('toolCalls must be an array')
      for (const call of message.toolCalls) {
        if (!isNonEmptyString(call?.callId)) invalid('toolCalls[].callId must be a non-empty string')
        if (!isNonEmptyString(call?.name)) invalid('toolCalls[].name must be a non-empty string')
        if (typeof call?.arguments !== 'string') invalid('toolCalls[].arguments must be a string')
      }
    }
  }
  if (request.maxTokens !== undefined) {
    if (!Number.isInteger(request.maxTokens) || request.maxTokens <= 0) {
      invalid('maxTokens must be a positive integer')
    }
  }
  if (request.temperature !== undefined) {
    if (
      typeof request.temperature !== 'number'
      || !Number.isFinite(request.temperature)
      || request.temperature < 0
      || request.temperature > 2
    ) {
      invalid('temperature must be a number within [0,2]')
    }
  }
  if (request.reasoningEffort !== undefined && !isNonEmptyString(request.reasoningEffort)) {
    invalid('reasoningEffort must be a non-empty string')
  }
  if (request.stop !== undefined && !isStopList(request.stop)) {
    invalid('stop must be a non-empty array of non-empty strings')
  }
}

/** 把 provider 抛出的任意错误包成 `LLM_PROVIDER_FAILED`，保留原始说明与失败码。 */
function providerFailure(route: ModelRoute, error: unknown): LlmError {
  const detail = error instanceof Error ? error.message : String(error)
  return new LlmError(
    'LLM_PROVIDER_FAILED',
    `provider "${route.provider}" failed: ${detail}`,
    { code: 'PROVIDER_ERROR', message: detail },
  )
}

/** 错误是否来自取消：信号已中止，或错误本身是 AbortError。 */
function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) return true
  return error instanceof Error && error.name === 'AbortError'
}

/** provider 失败时由注册表生成的终止事件形状。 */
type FailureEvent = Extract<StreamEvent, { readonly type: 'error' | 'aborted' }>

/**
 * 把 provider 抛出的错误翻译成终止事件。
 *
 * `LlmProviderError` 的码原样保留；其它错误归为 `PROVIDER_ERROR`，消息沿用
 * `provider "<id>" failed: <detail>` 的形状；取消优先判断，统一落成 `ABORTED`。
 * @param route - 本次调用的 route，用于消息里的 provider 名。
 * @param error - provider 抛出的错误。
 * @param signal - 调用方给的取消信号；已中止时按取消处理。
 * @returns 一条 `error` 或 `aborted` 终止事件。
 */
function failureEvent(
  route: ModelRoute,
  error: unknown,
  signal: AbortSignal | undefined,
): FailureEvent {
  const detail = error instanceof Error ? error.message : String(error)
  if (isAbort(error, signal)) {
    return Object.freeze({
      type: 'aborted',
      code: 'ABORTED',
      message: `provider "${route.provider}" aborted: ${detail}`,
    })
  }
  if (error instanceof LlmProviderError) {
    return Object.freeze({ type: 'error', code: error.code, message: error.message })
  }
  return Object.freeze({
    type: 'error',
    code: 'PROVIDER_ERROR',
    message: `provider "${route.provider}" failed: ${detail}`,
  })
}

/** 没有终止事件时补上的合成错误。 */
const MISSING_TERMINAL: FailureEvent = Object.freeze({
  type: 'error',
  code: 'PROVIDER_ERROR',
  message: 'provider stream ended without a terminal event',
})

/** 重试退避的默认基数（毫秒）。 */
const DEFAULT_RETRY_BASE_DELAY_MS = 250

/** `requestsPerMinute` 的滑动窗口长度（毫秒）。 */
const RATE_WINDOW_MS = 60_000

/** 会触发同一目标内重试的失败码；其它失败直接进入下一个 fallback 目标。 */
const RETRYABLE_FAILURES: ReadonlySet<LlmFailureCode> = new Set(['RATE_LIMIT', 'PROVIDER_ERROR'])

/** 调用链上的一个链位：真正的 provider 与模型名。 */
interface ChainTarget {
  /** 目标 provider 身份。 */
  readonly provider: ProviderId
  /** 目标模型名。 */
  readonly model: string
}

/** 一次真实 attempt 的结局；终止事件由调用方决定是否转发。 */
type AttemptOutcome =
  | {
    /** 正常结束。 */
    readonly outcome: 'completed'
    /** provider 的 `done` 事件，原样转发。 */
    readonly terminal: StreamEvent
    /** 是否已经向调用方转发过非终止事件。 */
    readonly visible: boolean
  }
  | {
    /** 被取消。 */
    readonly outcome: 'cancelled'
    /** 取消终止事件，原样转发。 */
    readonly terminal: StreamEvent
    /** 是否已经向调用方转发过非终止事件。 */
    readonly visible: boolean
  }
  | {
    /** 失败。 */
    readonly outcome: 'failed'
    /** 稳定失败码与说明。 */
    readonly failure: { readonly code: LlmProviderFailureCode; readonly message: string }
    /** 已翻译好的 `error` 终止事件。 */
    readonly terminal: StreamEvent
    /** 是否已经向调用方转发过非终止事件。 */
    readonly visible: boolean
    /** 端点要求的等待毫秒；只有抛出的 `LlmProviderError` 会带。 */
    readonly retryAfterMs?: number
  }

/**
 * 一次逻辑调用的链位摘要。
 *
 * `stream()` 不保存它；`call()` 用它把「尝试过哪些 route」写进失败消息。
 */
interface CallTrace {
  /** 按顺序尝试过的 `provider/model` 标签。 */
  readonly tried: string[]
}

/**
 * 构造一条取消终止事件。
 * @param route - 当前链位的 route，用于消息里的 provider 名。
 * @param detail - 取消的具体说明。
 * @returns 冻结的 `aborted` 终止事件。
 */
function abortedEvent(route: ModelRoute, detail: string): StreamEvent {
  return Object.freeze({
    type: 'aborted',
    code: 'ABORTED',
    message: `provider "${route.provider}" aborted: ${detail}`,
  })
}

/**
 * 组装一次逻辑调用要走的链：先主 provider，再按主 provider 策略里声明的顺序。
 * @param route - 请求里的 route，作为主链位与 fallback 的默认模型。
 * @param policy - 主 provider 当前生效的策略；没有策略时为 undefined。
 * @returns 有序的链位列表。
 */
function chainOf(route: ModelRoute, policy: LlmProviderPolicy | undefined): readonly ChainTarget[] {
  const primary: ChainTarget = { provider: route.provider, model: route.model }
  if (policy?.fallback === undefined) return Object.freeze([primary])
  return Object.freeze([
    primary,
    ...policy.fallback.map((target) => ({
      provider: target.provider,
      model: target.model ?? route.model,
    })),
  ])
}

/** 一次 attempt 结束后交给 `onAttempt` 的报告；未知字段不出现。 */
function attemptReport(
  attempt: number,
  target: ChainTarget,
  outcome: AttemptOutcome,
): LlmAttemptReport {
  const terminal = outcome.terminal
  const usage = 'usage' in terminal ? terminal.usage : undefined
  const base = {
    attempt,
    provider: target.provider,
    model: target.model,
    ...(usage === undefined ? {} : { usage }),
  }
  if (outcome.outcome === 'completed') {
    return Object.freeze({ ...base, outcome: 'completed' as const })
  }
  if (outcome.outcome === 'cancelled') {
    return Object.freeze({
      ...base,
      outcome: 'cancelled' as const,
      error: Object.freeze({
        code: 'ABORTED' as const,
        message: (terminal as Extract<StreamEvent, { readonly type: 'aborted' }>).message,
      }),
    })
  }
  return Object.freeze({
    ...base,
    outcome: 'failed' as const,
    error: Object.freeze({ code: outcome.failure.code, message: outcome.failure.message }),
  })
}

/** 排队等配额的一次 attempt。 */
interface QuotaWaiter {
  /** 调用方的取消信号；排队期间被取消时立即出队。 */
  readonly signal?: AbortSignal
  /**
   * 拿到配额。
   * @param release - 归还配额的函数。
   */
  admit(release: () => void): void
  /**
   * 结算为失败。
   * @param error - 抛给 attempt 的错误。
   */
  reject(error: unknown): void
}

/**
 * 一个 provider 的限流配额：并发上限与每分钟 attempt 上限。
 *
 * 配额挂在注册记录上，跨调用共享；按 attempt 取用与归还，不按逻辑调用。
 * 窗口由可注入的时钟推进，等待由可注入的 `wait` 完成，两者都来自注册表，
 * 测试可以替换而不真的等 60 秒。
 */
class AttemptGate {
  /** 当前生效的限流策略；`configure()` 成功时替换。 */
  private limits: LlmLimitPolicy | undefined
  /** 仍在排队等配额的 attempt，按到达顺序。 */
  private readonly waiters: QuotaWaiter[] = []
  /** 滑动窗口内已放行的开始时刻。 */
  private readonly starts: number[] = []
  /** 当前进行中的 attempt 数。 */
  private active = 0
  /** 是否已有一个 `pump()` 在推进队列。 */
  private pumping = false

  /**
   * @param clock - 读取当前时间的函数，驱动滑动窗口。
   * @param wait - 等待若干毫秒的函数；排队与窗口等待共用它。
   */
  constructor(
    private readonly clock: () => number,
    private readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>,
  ) {}

  /**
   * 替换限流策略并尝试放行排队中的 attempt。
   * @param limits - 新的限流策略；undefined 表示不限流。
   */
  setLimits(limits: LlmLimitPolicy | undefined): void {
    this.limits = limits
    void this.pump()
  }

  /**
   * 为一个 attempt 取配额；超限时排队直到放行。
   * @param signal - 调用方的取消信号；排队中被取消时以 AbortError 拒绝。
   * @returns 归还配额的函数；同一个 attempt 只能归还一次。
   */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted === true) throw abortError()
    return await new Promise<() => void>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }
      const waiter: QuotaWaiter = {
        signal,
        admit: (release) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(release)
        },
        reject: (error) => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        },
      }
      /** 排队期间被取消：出队并立即结算。 */
      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        waiter.reject(abortError())
        void this.pump()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
      void this.pump()
    })
  }

  /** 归还一个配额并放行队首。 */
  private release(): void {
    this.active -= 1
    void this.pump()
  }

  /**
   * 丢掉已经滑出窗口的开始时刻。
   * @param at - 当前时间。
   */
  private prune(at: number): void {
    while (this.starts.length > 0) {
      const oldest = this.starts[0]
      if (oldest === undefined || at - oldest < RATE_WINDOW_MS) return
      this.starts.shift()
    }
  }

  /**
   * 按 FIFO 放行能进的 attempt；队首等窗口时先等窗口，再继续。
   *
   * 同时只有一个 `pump()` 在推进，避免并发 `release()` 重复放行队首。
   */
  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.waiters.length > 0) {
        const limits = this.limits
        const concurrency = limits?.concurrency
        const perMinute = limits?.requestsPerMinute
        if (concurrency !== undefined && this.active >= concurrency) return
        if (perMinute !== undefined) {
          const at = this.clock()
          this.prune(at)
          if (this.starts.length >= perMinute) {
            const oldest = this.starts[0]
            const remaining = oldest === undefined ? 1 : Math.max(1, RATE_WINDOW_MS - (at - oldest))
            // 只等队首自己的信号：其它排队者还没到窗口判断，不需要各自的等待。
            try {
              await this.wait(remaining, this.waiters[0]?.signal)
            } catch {
              // 取消由该 waiter 的 abort 监听结算；这里继续推进队列。
            }
            continue
          }
        }
        const next = this.waiters.shift()
        if (next === undefined) return
        this.active += 1
        if (perMinute !== undefined) this.starts.push(this.clock())
        next.admit(() => this.release())
      }
    } finally {
      this.pumping = false
    }
  }
}

/** 空的 provider 配置；冻结后共享，避免每次构建时新建对象。 */
const EMPTY_CONFIG: LlmProviderConfig = Object.freeze({})

/** 规范化后的 provider 描述：只保留已声明的字段。 */
interface ProviderDescriptor {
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

/**
 * 一个 provider 的端点发现缓存。
 *
 * `models` 只由成功刷新写入；失败不改动它，只在 `error` 里留下这次失败的原因。
 */
interface ProviderCatalog {
  /** 最近一次成功发现的模型目录；从未成功刷新过时为空数组。 */
  readonly models: readonly LlmModelInfo[]
  /** 最近一次发现失败的原因；成功刷新会清掉它。 */
  readonly error?: string
}

/** 空的发现缓存；冻结后共享，避免每次挂载时新建对象。 */
const EMPTY_CATALOG: ProviderCatalog = Object.freeze({ models: Object.freeze([]) })

/** 注册表里一条 provider 记录：工厂或构建器、静态描述、配置结果与发现缓存。 */
interface ProviderRegistration {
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

/** 把一个模型的元数据复制成内部对象并冻结；未声明的可选字段不出现。 */
function normalizeModel(model: LlmModelInfo): LlmModelInfo {
  const efforts = model.reasoningEfforts?.map((effort) => Object.freeze({
    id: effort.id,
    ...(effort.label === undefined ? {} : { label: effort.label }),
  }))
  return Object.freeze({
    id: model.id,
    ...(model.label === undefined ? {} : { label: model.label }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
    ...(efforts === undefined ? {} : { reasoningEfforts: Object.freeze(efforts) }),
    ...(model.inputModalities === undefined
      ? {}
      : { inputModalities: Object.freeze([...model.inputModalities]) }),
    ...(model.systemPromptUpdate === undefined
      ? {}
      : { systemPromptUpdate: model.systemPromptUpdate }),
  })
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

/** 复制并冻结一份配置；未声明的可选字段不出现。 */
function normalizeConfig(config: LlmProviderConfig | undefined): LlmProviderConfig {
  if (config === undefined) return EMPTY_CONFIG
  const policy = normalizePolicy(config.policy)
  return Object.freeze({
    ...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
    ...(config.apiKeyEnv === undefined ? {} : { apiKeyEnv: config.apiKeyEnv }),
    ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
    ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
    ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
    ...(policy === undefined ? {} : { policy }),
  })
}

/** 复制并冻结一份描述。 */
function normalizeDescriptor(descriptor: LlmProviderDescriptor): ProviderDescriptor {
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
 * 校验一份模型目录，返回第一个问题；目录合法时返回 undefined。
 *
 * 只做结构校验：字段类型、正整数、枚举取值、同一模型内力度 id 不重复。
 * 唯一的使用者是 `refreshModels()`，校验的是端点发现的结果。
 */
function modelCatalogError(models: unknown, field: string): string | undefined {
  if (!Array.isArray(models)) return `${field} must be an array`
  for (const [index, model] of models.entries()) {
    const at = `${field}[${index}]`
    if (model === null || typeof model !== 'object') return `${at} must be a model object`
    const candidate = model as LlmModelInfo
    if (!isNonEmptyString(candidate.id)) return `${at}.id must be a non-empty string`
    if (candidate.label !== undefined && !isNonEmptyString(candidate.label)) {
      return `${at}.label must be a non-empty string`
    }
    if (
      candidate.contextWindow !== undefined
      && (!Number.isInteger(candidate.contextWindow) || candidate.contextWindow <= 0)
    ) {
      return `${at}.contextWindow must be a positive integer`
    }
    if (
      candidate.maxOutputTokens !== undefined
      && (!Number.isInteger(candidate.maxOutputTokens) || candidate.maxOutputTokens <= 0)
    ) {
      return `${at}.maxOutputTokens must be a positive integer`
    }
    if (candidate.reasoningEfforts !== undefined) {
      if (!Array.isArray(candidate.reasoningEfforts)) return `${at}.reasoningEfforts must be an array`
      const seen = new Set<string>()
      for (const [effortIndex, effort] of candidate.reasoningEfforts.entries()) {
        const effortAt = `${at}.reasoningEfforts[${effortIndex}]`
        if (effort === null || typeof effort !== 'object') {
          return `${effortAt} must be a reasoning effort object`
        }
        if (!isNonEmptyString(effort.id)) return `${effortAt}.id must be a non-empty string`
        if (effort.label !== undefined && !isNonEmptyString(effort.label)) {
          return `${effortAt}.label must be a non-empty string`
        }
        if (seen.has(effort.id)) return `${effortAt}.id "${effort.id}" is duplicated`
        seen.add(effort.id)
      }
    }
    if (candidate.inputModalities !== undefined) {
      if (!Array.isArray(candidate.inputModalities)) {
        return `${at}.inputModalities must be an array`
      }
      for (const modality of candidate.inputModalities) {
        if (modality !== 'text' && modality !== 'image') {
          return `${at}.inputModalities may only contain "text" or "image"`
        }
      }
    }
    if (
      candidate.systemPromptUpdate !== undefined
      && candidate.systemPromptUpdate !== 'in-history'
      && candidate.systemPromptUpdate !== 'leading'
    ) {
      return `${at}.systemPromptUpdate must be "in-history" or "leading"`
    }
  }
  return undefined
}

/** 校验一份 provider 描述，返回第一个问题；合法时返回 undefined。 */
function descriptorError(descriptor: LlmProviderDescriptor): string | undefined {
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
 * `maxTokens` 正整数、`temperature` 在 [0,2] 内；`policy` 由
 * {@link policyError} 单独校验。
 */
function configError(config: LlmProviderConfig): string | undefined {
  if (config === null || typeof config !== 'object') return 'config must be an object'
  if (config.baseURL !== undefined) {
    if (!isNonEmptyString(config.baseURL)) return 'config.baseURL must be a non-empty string'
    if (!/^https?:\/\//.test(config.baseURL)) {
      return 'config.baseURL must start with "http://" or "https://"'
    }
  }
  if (config.apiKeyEnv !== undefined && !isNonEmptyString(config.apiKeyEnv)) {
    return 'config.apiKeyEnv must be a non-empty string'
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

/** 校验调用参数；失败抛 `LLM_INVALID_CALL_CONFIG`。 */
function assertValidControls(controls: LlmCallControls | undefined): void {
  if (controls === undefined) return
  if (controls.reasoningEffort !== undefined && !isNonEmptyString(controls.reasoningEffort)) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: reasoningEffort must be a non-empty string',
    )
  }
  if (
    controls.maxTokens !== undefined
    && (!Number.isInteger(controls.maxTokens) || controls.maxTokens <= 0)
  ) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: maxTokens must be a positive integer',
    )
  }
  if (
    controls.temperature !== undefined
    && (typeof controls.temperature !== 'number'
      || !Number.isFinite(controls.temperature)
      || controls.temperature < 0
      || controls.temperature > 2)
  ) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: temperature must be a number within [0,2]',
    )
  }
  if (controls.stop !== undefined && !isStopList(controls.stop)) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: stop must be a non-empty array of non-empty strings',
    )
  }
}

/**
 * 构造一个与 DOM/Node 无关的 AbortError。
 * @returns `name === 'AbortError'` 的错误。
 */
function abortError(): Error {
  const error = new Error('call cancelled')
  error.name = 'AbortError'
  return error
}

/**
 * 调用前检查取消信号；已取消时抛 AbortError。
 * @param signal - 调用方传入的信号。
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError()
}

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
   * 向适配器现场取一次精确模型能力。
   *
   * 没有 `resolveModel` 钩子、模型未被适配器识别（返回 undefined）时返回
   * undefined，调用面就按「模型未列出」处理。钩子抛出的分类失败与返回的
   * 非法结构都按 provider 失败抛出，不悄悄降级成「未列出」：能力查不到和
   * 适配器坏了是两件事。
   * @param route - 本次要调用的 route。
   * @param registration - 该 route 的注册记录；未注册时 undefined。
   * @returns 冻结的模型能力，或 undefined。
   */
  private async resolveCallModel(
    route: ModelRoute,
    registration: ProviderRegistration | undefined,
    signal?: AbortSignal,
  ): Promise<LlmModelInfo | undefined> {
    const resolver = registration?.descriptor?.resolveModel
    if (registration === undefined || resolver === undefined) return undefined
    throwIfAborted(signal)
    let resolved: LlmModelInfo | undefined
    try {
      resolved = await resolver({ model: route.model, config: registration.config, ...(signal === undefined ? {} : { signal }) })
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
    assertValidControls(controls)
    throwIfAborted(signal)
    const registration = this.registrations.get(route.provider)
    const defaults = registration?.config
    const model = await this.resolveCallModel(route, registration, signal)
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
            this.notify(options, attemptReport(attempt, target, result))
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
    let visible = false
    try {
      for await (const event of provider.stream(request, signal)) {
        if (event.type === 'done') return { outcome: 'completed', terminal: event, visible }
        if (event.type === 'error') {
          return {
            outcome: 'failed',
            failure: { code: event.code, message: event.message },
            terminal: event,
            visible,
          }
        }
        if (event.type === 'aborted') return { outcome: 'cancelled', terminal: event, visible }
        visible = true
        yield event
      }
    } catch (error) {
      return this.failureOutcome(route, error, signal, visible)
    }
    // provider 正常结束却没有终止事件：按 provider 失败处理，交给策略决定重试。
    return {
      outcome: 'failed',
      failure: { code: 'PROVIDER_ERROR', message: MISSING_TERMINAL.message },
      terminal: MISSING_TERMINAL,
      visible,
    }
  }

  /**
   * 把一个抛出的错误翻译成 attempt 的取消或失败结局。
   * @param route - 本次 attempt 的 route，用于消息里的 provider 名。
   * @param error - provider 或构建器抛出的错误。
   * @param signal - 调用方的取消信号。
   * @param visible - 该 attempt 是否已经产出过事件。
   * @returns 取消或失败结局。
   */
  private failureOutcome(
    route: ModelRoute,
    error: unknown,
    signal: AbortSignal | undefined,
    visible: boolean,
  ): AttemptOutcome {
    const event = failureEvent(route, error, signal)
    if (event.type === 'aborted') return { outcome: 'cancelled', terminal: event, visible }
    return {
      outcome: 'failed',
      failure: { code: event.code, message: event.message },
      terminal: event,
      visible,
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
    const base = policy?.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
    let delay = base * 2 ** (index - 1)
    const maxDelayMs = policy?.maxDelayMs
    if (maxDelayMs !== undefined) delay = Math.min(delay, maxDelayMs)
    if (code === 'RATE_LIMIT' && retryAfterMs !== undefined) {
      delay = Math.max(delay, retryAfterMs)
    }
    try {
      await this.wait(delay, signal)
      return true
    } catch {
      return false
    }
  }

  /**
   * 交付一条 attempt 报告；回调异常被捕获并忽略，不影响调用。
   * @param options - 调用选项。
   * @param report - 本次 attempt 的报告。
   */
  private notify(options: LlmCallOptions | undefined, report: LlmAttemptReport): void {
    const callback = options?.onAttempt
    if (callback === undefined) return
    try {
      callback(report)
    } catch {
      // 报告是可观测性，不是调用路径：它的异常不能改变这次调用的结果。
    }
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
