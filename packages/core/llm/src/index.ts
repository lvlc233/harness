/**
 * LLM service（`ctx.llm`）：拥有 provider 工厂注册表，按 route 选择 provider，
 * 校验请求后原样转发事件流，或把事件流聚合成一条完整回复。
 *
 * 本模块不持有任何模型连接，也不发 HTTP：provider 由外部注册，
 * 连接细节留在 provider 自己的闭包里。形状词汇在 `types.ts`。
 *
 * @module @new-harness/llm
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import { LlmError } from './types.ts'
import type {
  ChatReply,
  ChatRequest,
  FinishReason,
  LlmProvider,
  LlmUsage,
  ModelRoute,
  ProviderFactory,
  ProviderId,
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

/** 校验请求的最小契约；只拦调用方笔误，不替 provider 判断模型语义。 */
function assertValidRequest(request: ChatRequest): void {
  if (!isNonEmptyString(request.route?.provider)) invalid('route.provider must be a non-empty string')
  if (!isNonEmptyString(request.route?.model)) invalid('route.model must be a non-empty string')
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    invalid('messages must contain at least one message')
  }
  for (const message of request.messages) {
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
}

/** 把 provider 抛出的任意错误包成 `LLM_PROVIDER_FAILED`，保留原始说明。 */
function providerFailure(route: ModelRoute, error: unknown): LlmError {
  const detail = error instanceof Error ? error.message : String(error)
  return new LlmError('LLM_PROVIDER_FAILED', `provider "${route.provider}" failed: ${detail}`)
}

/**
 * 挂载为 `ctx.llm` 的 provider 注册表。
 *
 * provider 由外部注册；同一 provider 后注册者覆盖先注册者。注册绑定在
 * 调用方 fiber 上，fiber 销毁时对应注册一并移除。
 */
export class LlmRegistry extends Service {
  private registrations = new Map<ProviderId, { readonly factory: ProviderFactory }>()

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
    const registration = { factory }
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

  /**
   * 是否已有该 route 的 provider。
   *
   * 只按 `route.provider` 判断；`route.model` 由 provider 工厂自己解释。
   * @param route - 待检查的 route。
   * @returns 该 provider 已注册时为 true。
   */
  has(route: ModelRoute): boolean {
    return this.registrations.has(route.provider)
  }

  /**
   * 校验并流式调用。
   *
   * 校验与 provider 查找在调用时同步完成，失败直接抛错；provider 自身
   * 在迭代中抛出的错误转成 `LLM_PROVIDER_FAILED` 并从流里抛出。
   * @param request - 对话请求；进入 provider 前会被深拷贝并冻结。
   * @param options - 可选取消信号，原样转交给 provider。
   * @returns provider 的事件流，事件原样透传。
   */
  stream(request: ChatRequest, options?: { signal?: AbortSignal }): AsyncIterable<StreamEvent> {
    assertValidRequest(request)
    const frozen = freezeData(copyData(request))
    return this.forward(this.open(frozen.route), frozen, options?.signal)
  }

  /**
   * 校验并聚合流，返回完整回复。
   *
   * 正文取全部 `text-delta` 的拼接，工具调用与结束原因取自事件流；
   * 流没有 `done` 事件时视为 provider 失败。
   * @param request - 对话请求；进入 provider 前会被深拷贝并冻结。
   * @param options - 可选取消信号，原样转交给 provider。
   * @returns 聚合后的回复。
   */
  async call(request: ChatRequest, options?: { signal?: AbortSignal }): Promise<ChatReply> {
    const parts: string[] = []
    const toolCalls: ToolCall[] = []
    let finishReason: FinishReason | undefined
    let usage: LlmUsage | undefined

    for await (const event of this.stream(request, options)) {
      if (event.type === 'text-delta') parts.push(event.text)
      else if (event.type === 'tool-call') {
        toolCalls.push({ callId: event.callId, name: event.name, arguments: event.arguments })
      } else {
        finishReason = event.finishReason
        usage = event.usage
      }
    }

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

  /** 按 route 找到工厂并构建本次调用的 provider。 */
  private open(route: ModelRoute): LlmProvider {
    const registration = this.registrations.get(route.provider)
    if (registration === undefined) {
      throw new LlmError('LLM_NO_PROVIDER', `no llm provider registered for "${route.provider}"`)
    }
    try {
      return registration.factory(route)
    } catch (error) {
      throw providerFailure(route, error)
    }
  }

  /** 把 provider 的事件流原样转发，并把中途的失败归一成 `LLM_PROVIDER_FAILED`。 */
  private async *forward(
    provider: LlmProvider,
    request: ChatRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    try {
      for await (const event of provider.stream(request, signal)) yield event
    } catch (error) {
      throw providerFailure(request.route, error)
    }
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `LlmRegistry` service 提供的 provider 注册表。 */
    llm: LlmRegistry
  }
}

export default LlmRegistry
