/**
 * Anthropic provider：把 llm 请求映射到 Messages API 的流式 SSE。
 *
 * 只做协议适配：system 消息拆成顶层 `system`，tool 结果映射成
 * `tool_result` block，`tool_use` 增量聚合成 `tool-call` 事件。不认识
 * agent、record、loop。
 *
 * @module @new-harness/llm-anthropic
 */

import { LlmProviderError, filePlaceholderText, imagePlaceholderText, inlineImageData } from '@new-harness/llm'
import type {
  ChatRequest,
  ContentBlock,
  FinishReason,
  LlmContent,
  LlmMessage,
  LlmModelInfo,
  LlmModelProbeInput,
  LlmProvider,
  LlmProviderCreateInput,
  LlmProviderDescriptor,
  LlmRole,
  LlmUsage,
  ReasoningBlock,
  StreamEvent,
  ToolSchema,
} from '@new-harness/llm'
import type { AnthropicModelProbeOptions, AnthropicOptions } from './types.ts'

export * from './types.ts'

/** 模型探测的默认超时；端点不回话时不无限等下去。 */
const DEFAULT_PROBE_TIMEOUT_MS = 10_000

/** 未给 `maxTokens` 时请求体里的默认输出上限。 */
const DEFAULT_MAX_TOKENS = 4096

/**
 * `reasoningEffort` → 扩展思考预算（tokens）的映射表。
 *
 * Messages API 只认 `thinking.budget_tokens`，没有抽象的力度字段，所以这里把
 * 宿主声明的力度档位翻成预算：`low` 2K、`medium` 4K、`high` 8K、`max` 16K。
 * 表里没有的力度（例如 `off` 或 provider 自定义 id）保持不映射——不猜一个
 * 预算，也不把请求改写成语义不同的东西。
 */
const THINKING_BUDGETS: Readonly<Record<string, number>> = Object.freeze({
  low: 2_048,
  medium: 4_096,
  high: 8_192,
  max: 16_384,
})

/** Messages API 允许的最小思考预算。 */
const MIN_THINKING_BUDGET = 1_024

/**
 * 按请求里的推理力度算出 thinking block。
 *
 * API 要求 `budget_tokens` 小于 `max_tokens`：映射后的预算放不下时（例如
 * `max_tokens` 只有 1024）保持不映射，而不是悄悄降低档位。
 * @param request - 本地请求。
 * @param maxTokens - 本次请求实际发送的 `max_tokens`。
 * @returns thinking 字段；力度无对应档位或预算放不下时为 undefined。
 */
function thinkingFor(
  request: ChatRequest,
  maxTokens: number,
): { readonly type: 'enabled'; readonly budget_tokens: number } | undefined {
  const effort = request.reasoningEffort
  if (effort === undefined) return undefined
  const budget = THINKING_BUDGETS[effort]
  if (budget === undefined) return undefined
  const clamped = Math.min(budget, maxTokens - 1)
  if (clamped < MIN_THINKING_BUDGET) return undefined
  return { type: 'enabled', budget_tokens: clamped }
}

/**
 * Anthropic provider 的静态描述。
 *
 * 不列任何模型：模型由部署与端点决定，目录由注册表的 `refreshModels()` 向
 * `/v1/models` 发现后缓存。`probeModels` 让
 * `ctx.llm.refreshModels('anthropic')` 问一次实际可用的模型。
 */
export const anthropicDescriptor: LlmProviderDescriptor = Object.freeze({
  id: 'anthropic',
  label: 'Anthropic',
  settingsKey: 'llm.anthropic',
  defaultBaseURL: 'https://api.anthropic.com',
  baseURLEnv: Object.freeze(['ANTHROPIC_BASE_URL']),
  apiKeyEnv: Object.freeze(['ANTHROPIC_API_KEY']),
  probeModels: (input: LlmModelProbeInput) => probeAnthropicModelsFromConfig(input),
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

/**
 * 把 HTTP 状态码翻译成可分类的失败。
 *
 * 401/403 是鉴权失败，429 是限流，400 且正文提到上下文/长度/token 是上下文
 * 窗口超限，其余 4xx 是请求非法，5xx 归为端点错误。
 * @param status - HTTP 状态码。
 * @param detail - 响应正文（调用方已截断）。
 * @returns 带稳定失败码的错误。
 */
function httpFailure(status: number, detail: string): LlmProviderError {
  const suffix = detail === '' ? '' : ` ${detail}`
  const message = `anthropic request failed: HTTP ${status}${suffix}`
  if (status === 401 || status === 403) return new LlmProviderError('AUTH', message)
  if (status === 429) return new LlmProviderError('RATE_LIMIT', message)
  if (status === 400 && /context|length|tokens?/i.test(detail)) {
    return new LlmProviderError('CONTEXT_WINDOW', message)
  }
  if (status >= 400 && status < 500) return new LlmProviderError('INVALID_REQUEST', message)
  return new LlmProviderError('PROVIDER_ERROR', message)
}

/**
 * 判断错误是否来自 `AbortSignal.timeout()` 的超时中止。
 *
 * 超时的 reason 是 `DOMException`，名字为 `TimeoutError`；外部传进来的
 * `AbortController` 中止则是 `AbortError`，两者要分开处理。
 * @param error - 捕获到的错误。
 * @returns 是超时中止时为 true。
 */
function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError'
}

/**
 * 读取错误响应正文并截断，用于错误消息。
 * @param response - 非 2xx 的响应。
 * @returns 最多 500 字符的正文；读取失败时为空串。
 */
async function errorDetail(response: Response): Promise<string> {
  const text = await response.text().catch(() => '')
  return text.slice(0, 500)
}

/**
 * 把流内的 `error` 事件翻译成可分类的失败。
 * @param type - Anthropic 的错误类型（例如 `rate_limit_error`）。
 * @param message - 错误事件里的说明。
 * @returns 带稳定失败码的错误。
 */
function streamFailure(type: string | undefined, message: string): LlmProviderError {
  const text = `anthropic stream returned an error event: ${message}`
  if (type === 'authentication_error' || type === 'permission_error') {
    return new LlmProviderError('AUTH', text)
  }
  if (type === 'rate_limit_error') return new LlmProviderError('RATE_LIMIT', text)
  if (type === 'invalid_request_error') return new LlmProviderError('INVALID_REQUEST', text)
  if (type === 'request_too_large') return new LlmProviderError('CONTEXT_WINDOW', text)
  return new LlmProviderError('PROVIDER_ERROR', text)
}

/**
 * 解析 `/v1/models` 响应，只保留带非空 `id` 的条目，并用 `display_name` 作 label。
 * @param payload - 解析后的 JSON。
 * @returns 冻结的模型元数据列表。
 */
function parseModelList(payload: unknown): readonly LlmModelInfo[] {
  const data = (payload as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) {
    throw new LlmProviderError('PROVIDER_ERROR', 'anthropic models response has no data array')
  }
  const models: LlmModelInfo[] = []
  for (const entry of data) {
    const item = entry as { id?: unknown; display_name?: unknown } | null
    const id = item?.id
    if (typeof id !== 'string' || id.trim() === '') continue
    const label = item?.display_name
    models.push(Object.freeze({
      id,
      ...(typeof label === 'string' && label.trim() !== '' ? { label } : {}),
    }))
  }
  return Object.freeze(models)
}

/** Anthropic 的 content block。 */
type WireBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'thinking'; readonly thinking: string; readonly signature?: string }
  | {
    readonly type: 'image'
    readonly source: { readonly type: 'base64'; readonly media_type: string; readonly data: string }
  }
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: unknown }
  | { readonly type: 'tool_result'; readonly tool_use_id: string; readonly content: string }

/** Anthropic 的 wire 消息。 */
interface WireMessage {
  readonly role: 'user' | 'assistant'
  readonly content: string | readonly WireBlock[]
}

/** SSE 事件的通用形状。 */
interface WireEvent {
  readonly type?: string
  readonly error?: { readonly type?: string; readonly message?: string }
  readonly message?: {
    readonly usage?: AnthropicWireUsage
  }
  readonly index?: number
  readonly content_block?: {
    readonly type?: string
    readonly id?: string
    readonly name?: string
    /** `thinking` 块的起始正文；通常为空，正文由 `thinking_delta` 追加。 */
    readonly thinking?: string
    /** `image` 块的字节来源；只支持 base64。 */
    readonly source?: {
      readonly type?: string
      readonly media_type?: string
      readonly data?: string
    }
  }
  readonly delta?: {
    readonly type?: string
    readonly text?: string
    readonly thinking?: string
    readonly signature?: string
    readonly partial_json?: string
    readonly stop_reason?: string | null
  }
  readonly usage?: AnthropicWireUsage
}

/** Anthropic 原始 usage：input_tokens 不含缓存读/写，三者共同组成总输入。 */
interface AnthropicWireUsage {
  readonly input_tokens?: number
  readonly output_tokens?: number
  readonly cache_read_input_tokens?: number
  readonly cache_creation_input_tokens?: number
}

/** 取非负有限数字；其他值当没有，不用 0 冒充。 */
function nonNegativeNumberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 合并 message_start 与 message_delta 的 usage：delta 常常只带输出字段。 */
function mergeAnthropicUsage(previous: AnthropicWireUsage | undefined, raw: AnthropicWireUsage): AnthropicWireUsage {
  const next: { -readonly [K in keyof AnthropicWireUsage]: AnthropicWireUsage[K] } = { ...(previous ?? {}) }
  if (raw.input_tokens !== undefined) next.input_tokens = raw.input_tokens
  if (raw.output_tokens !== undefined) next.output_tokens = raw.output_tokens
  if (raw.cache_read_input_tokens !== undefined) next.cache_read_input_tokens = raw.cache_read_input_tokens
  if (raw.cache_creation_input_tokens !== undefined) next.cache_creation_input_tokens = raw.cache_creation_input_tokens
  return next
}

/**
 * 归一 Anthropic usage：inputTokens 变成总提示 token（基础输入 + 缓存读 + 缓存写），
 * 与 OpenAI 的 prompt_tokens 口径及 pricing 的拆分假设一致。只有回执带了某字段才写对应缓存项。
 * @param raw - 合并后的原始 usage。
 * @returns 归一后的用量。
 */
function usageFromAnthropic(raw: AnthropicWireUsage): LlmUsage {
  const baseInput = nonNegativeNumberOf(raw.input_tokens) ?? 0
  const cacheRead = nonNegativeNumberOf(raw.cache_read_input_tokens)
  const cacheWrite = nonNegativeNumberOf(raw.cache_creation_input_tokens)
  return {
    inputTokens: baseInput + (cacheRead ?? 0) + (cacheWrite ?? 0),
    outputTokens: nonNegativeNumberOf(raw.output_tokens) ?? 0,
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
  }
}

/**
 * 造一个「请求非法」的稳定失败。
 * @param reason - 人类可读的说明。
 * @returns 带 `INVALID_REQUEST` 码的错误。
 */
function invalidContent(reason: string): LlmProviderError {
  return new LlmProviderError('INVALID_REQUEST', `anthropic invalid request: ${reason}`)
}

/**
 * 把正文压成纯文本：字符串原样，块数组里的图片换成确定性占位文本。
 *
 * system 与 assistant 的 wire 正文只收文本，tool 结果的 content 也是字符串；
 * 图片换成 `imagePlaceholderText()` 的文本，不塞 base64、也不悄悄丢掉。
 * user 的图片走 {@link toWireBlocks}，不受这里影响。
 * @param content - 消息正文。
 * @param role - 该消息的角色，用于错误消息。
 * @returns 纯文本正文。
 */
function textContent(content: LlmContent, role: LlmRole): string {
  if (typeof content === 'string') return content
  if (content.length === 0) throw invalidContent('content blocks must not be empty')
  let text = ''
  for (const block of content) {
    if (block.type === 'text') {
      text += block.text
      continue
    }
    if (block.type === 'image') {
      text += imagePlaceholderText(block)
      continue
    }
    if (block.type === 'file') {
      text += filePlaceholderText(block)
      continue
    }
    if (block.type === 'reasoning') {
      // 推理不是正文：assistant 的推理由 toWire() 单独映射成 thinking 块，
      // 其它角色出现它说明历史拼错了。
      if (role !== 'assistant') {
        throw invalidContent(`reasoning content is only valid on role="assistant", got role="${role}"`)
      }
      continue
    }
    throw invalidContent(`${(block as { type: string }).type} content is not supported on role="${role}"`)
  }
  return text
}

/**
 * 把正文块数组翻成 Messages API 的 content blocks。
 *
 * 字符串正文不走这里，保持原来的字符串形状；块数组逐块映射，图片只在 user
 * 消息上合法（base64 source）。
 * @param blocks - 消息正文块数组。
 * @param role - 该消息的角色，用于判定与错误消息。
 * @returns wire content blocks。
 */
function toWireBlocks(blocks: readonly ContentBlock[], role: LlmRole): WireBlock[] {
  if (blocks.length === 0) throw invalidContent('content blocks must not be empty')
  return blocks.map((block): WireBlock => {
    if (block.type === 'text') return { type: 'text', text: block.text }
    if (block.type === 'image') {
      if (role !== 'user') {
        throw invalidContent(`image content is only valid on role="user", got role="${role}"`)
      }
      const inline = inlineImageData(block)
      if (inline === undefined) {
        throw invalidContent('image attachment must be resolved to inline bytes before it reaches a provider')
      }
      return {
        type: 'image',
        source: { type: 'base64', media_type: inline.mediaType, data: inline.data },
      }
    }
    // 文件不解析字节：wire 上只留确定性文本占位，任何角色都不报错。
    if (block.type === 'file') return { type: 'text', text: filePlaceholderText(block) }
    throw invalidContent(`unsupported content block type "${(block as { type: string }).type}"`)
  })
}

/**
 * 取出 assistant 正文里可以回放给 Anthropic 的推理块。
 *
 * 只有本次请求开启 thinking 时才能回放：API 要求开了 thinking 的对话里，
 * assistant 的 thinking 块必须带 signature 且排在正文与 tool_use 之前。没有
 * signature 的块、或本次请求没开 thinking 时一律跳过，避免 API 拒绝。
 * @param content - assistant 消息正文。
 * @param includeThinking - 本次请求是否开启了 thinking。
 * @returns 排在 assistant 消息最前面的 thinking 块。
 */
function thinkingBlocksOf(content: LlmContent, includeThinking: boolean): WireBlock[] {
  if (!includeThinking || typeof content === 'string') return []
  const blocks: WireBlock[] = []
  for (const block of content) {
    if (block.type !== 'reasoning') continue
    if (block.signature === undefined || block.signature === '') continue
    blocks.push({ type: 'thinking', thinking: block.text, signature: block.signature })
  }
  return blocks
}

/**
 * 把本地消息转成 Anthropic 的 system 与 messages。
 * @param messages - 本地消息。
 * @param includeThinking - 本次请求是否开启 thinking；开启时回放带 signature 的推理块。
 * @returns system 文本与 wire 消息。
 */
function toWire(
  messages: readonly LlmMessage[],
  includeThinking: boolean,
): { system: string; messages: WireMessage[] } {
  const system: string[] = []
  const wire: WireMessage[] = []
  for (const message of messages) {
    if (message.role === 'system') {
      system.push(textContent(message.content, message.role))
      continue
    }
    if (message.role === 'tool') {
      const block: WireBlock = {
        type: 'tool_result',
        tool_use_id: message.toolCallId ?? '',
        content: textContent(message.content, message.role),
      }
      const previous = wire.at(-1)
      // 连续 tool 结果合并进同一条 user 消息。
      if (previous !== undefined && previous.role === 'user' && Array.isArray(previous.content)) {
        previous.content.push(block)
      } else {
        wire.push({ role: 'user', content: [block] })
      }
      continue
    }
    if (message.role === 'assistant') {
      const text = textContent(message.content, message.role)
      // 顺序由 API 决定：thinking 块在前，正文其次，tool_use 最后。
      const blocks: WireBlock[] = thinkingBlocksOf(message.content, includeThinking)
      if (text.length > 0) blocks.push({ type: 'text', text })
      for (const call of message.toolCalls ?? []) {
        let input: unknown = {}
        try {
          input = JSON.parse(call.arguments === '' ? '{}' : call.arguments) as unknown
        } catch {
          input = {}
        }
        blocks.push({ type: 'tool_use', id: call.callId, name: call.name, input })
      }
      wire.push({ role: 'assistant', content: blocks.length === 0 ? text : blocks })
      continue
    }
    wire.push({
      role: 'user',
      content: typeof message.content === 'string'
        ? message.content
        : toWireBlocks(message.content, message.role),
    })
  }
  return { system: system.join('\n\n'), messages: wire }
}

/**
 * 把本地工具声明转成 Anthropic 工具。
 * @param tool - 工具声明。
 * @returns wire 工具。
 */
function toWireTool(tool: ToolSchema): {
  readonly name: string
  readonly description: string
  readonly input_schema: Record<string, unknown>
} {
  return { name: tool.name, description: tool.description, input_schema: tool.parameters }
}

/**
 * 把 stop_reason 归一到本地三值。
 * @param reason - Anthropic 的 stop_reason。
 * @returns 本地结束原因。
 */
function mapStopReason(reason: string | null | undefined): FinishReason {
  if (reason === 'tool_use') return 'tool-calls'
  if (reason === 'max_tokens') return 'length'
  return 'stop'
}

/**
 * 读取 SSE 事件。
 * @param body - 响应体。
 * @returns 每个事件的 data 文本。
 */
async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r/g, '')
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const raw = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = raw
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
        if (data.length > 0) yield data.join('\n')
        boundary = buffer.indexOf('\n\n')
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/** Anthropic Messages API 的流式 provider。 */
export class AnthropicProvider implements LlmProvider {
  readonly #apiKey: string | undefined
  readonly #apiKeyEnv: string
  readonly #baseUrl: string
  readonly #version: string
  readonly #fetch: typeof fetch | undefined
  readonly #headers: Readonly<Record<string, string>>

  /**
   * @param options - key、base URL、API 版本、额外请求头与可注入的 fetch。
   */
  constructor(options: AnthropicOptions = {}) {
    this.#apiKey = options.apiKey
    this.#apiKeyEnv = options.apiKeyEnv ?? 'ANTHROPIC_API_KEY'
    this.#baseUrl = (options.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '')
    this.#version = options.version ?? '2023-06-01'
    this.#fetch = options.fetch
    this.#headers = options.headers ?? {}
  }

  /**
   * 发起流式请求。
   * @param request - 本地请求。
   * @param signal - 取消信号。
   * @returns llm 事件流。
   */
  async *stream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    const apiKey = this.#apiKey ?? process.env[this.#apiKeyEnv]
    if (apiKey === undefined || apiKey.trim() === '') {
      throw new LlmProviderError(
        'MISSING_CREDENTIAL',
        `anthropic api key is missing: set ${this.#apiKeyEnv} or pass apiKey`,
      )
    }
    const doFetch = this.#fetch ?? fetch
    const maxTokens = request.maxTokens ?? DEFAULT_MAX_TOKENS
    // reasoningEffort 只在能翻成 thinking budget 时映射；其它力度保持原行为。
    const thinking = thinkingFor(request, maxTokens)
    // 先算出本次是否开启 thinking：只有这时才回放带 signature 的推理块。
    const { system, messages } = toWire(request.messages, thinking !== undefined)
    let response: Response
    try {
      response = await doFetch(`${this.#baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': this.#version,
          ...this.#headers,
        },
        body: JSON.stringify({
          model: request.route.model,
          max_tokens: maxTokens,
          ...(system.length === 0 ? {} : { system }),
          messages,
          ...(request.tools === undefined || request.tools.length === 0
            ? {}
            : { tools: request.tools.map(toWireTool) }),
          // 强制调用：Messages API 用 `tool_choice` 表达，模型没有“不调”这一项。
          ...(request.toolChoice === undefined
            ? {}
            : { tool_choice: { type: 'tool', name: request.toolChoice.name } }),
          // 开启 thinking 时 API 只接受 temperature=1；省略该字段等于默认值 1，
          // 因此这时不发送调用方的 temperature，其余情况照常透传。
          ...(request.temperature === undefined || thinking !== undefined
            ? {}
            : { temperature: request.temperature }),
          ...(thinking === undefined ? {} : { thinking }),
          // 停止序列映射成 Messages API 的 stop_sequences；只在调用方给出时出现。
          ...(request.stop === undefined ? {} : { stop_sequences: request.stop }),
          stream: true,
        }),
        signal,
      })
    } catch (error) {
      // 取消保持原样抛出，交给注册表落成 aborted；网络错误归为端点错误。
      if (error instanceof Error && error.name === 'AbortError') throw error
      const detail = error instanceof Error ? error.message : String(error)
      throw new LlmProviderError('PROVIDER_ERROR', `anthropic request failed: ${detail}`)
    }
    if (!response.ok) {
      const detail = await errorDetail(response)
      throw httpFailure(response.status, detail)
    }
    if (response.body === null) {
      throw new LlmProviderError('PROVIDER_ERROR', 'anthropic response has no body')
    }

    const calls = new Map<number, { callId: string; name: string; arguments: string }>()
    // 进行中的 thinking 块：正文与 signature 都按 index 累积，流结束时随 done 整块交出。
    const thoughts = new Map<number, { text: string; signature?: string }>()
    let finishReason: FinishReason | undefined
    let rawUsage: AnthropicWireUsage | undefined

    for await (const data of sseData(response.body)) {
      let event: WireEvent
      try {
        event = JSON.parse(data) as WireEvent
      } catch {
        throw new LlmProviderError(
          'PROVIDER_ERROR',
          'anthropic stream contained a malformed SSE event',
        )
      }
      if (event.type === 'error') {
        throw streamFailure(event.error?.type, event.error?.message ?? 'unknown error')
      }
      if (event.type === 'message_start' && event.message?.usage !== undefined) {
        rawUsage = mergeAnthropicUsage(rawUsage, event.message.usage)
      }
      if (event.type === 'content_block_start' && event.index !== undefined) {
        if (event.content_block?.type === 'tool_use') {
          calls.set(event.index, {
            callId: event.content_block.id ?? `call-${event.index}`,
            name: event.content_block.name ?? '',
            arguments: '',
          })
        }
        if (event.content_block?.type === 'thinking') {
          thoughts.set(event.index, {
            text: typeof event.content_block.thinking === 'string' ? event.content_block.thinking : '',
          })
        }
        // 回复里出现 image 块时发 image 事件；只接受 base64 source，url source
        // 需要额外抓取，不属于适配器职责，显式报错而不是静默丢掉图片。
        if (event.content_block?.type === 'image') {
          const source = event.content_block.source
          if (
            source?.type !== 'base64'
            || typeof source.media_type !== 'string'
            || typeof source.data !== 'string'
            || source.data === ''
          ) {
            throw new LlmProviderError(
              'PROVIDER_ERROR',
              'anthropic image block must carry a base64 source',
            )
          }
          yield { type: 'image', mediaType: source.media_type, data: source.data }
        }
      }
      if (event.type === 'content_block_delta') {
        if (event.delta?.type === 'text_delta' && typeof event.delta.text === 'string' && event.delta.text !== '') {
          yield { type: 'text-delta', text: event.delta.text }
        }
        if (event.delta?.type === 'thinking_delta' && event.index !== undefined) {
          const current = thoughts.get(event.index)
          if (current !== undefined && typeof event.delta.thinking === 'string') {
            current.text += event.delta.thinking
          }
        }
        if (event.delta?.type === 'signature_delta' && event.index !== undefined) {
          const current = thoughts.get(event.index)
          if (current !== undefined && typeof event.delta.signature === 'string' && event.delta.signature !== '') {
            current.signature = event.delta.signature
          }
        }
        if (event.delta?.type === 'input_json_delta' && event.index !== undefined) {
          const current = calls.get(event.index)
          if (current !== undefined && typeof event.delta.partial_json === 'string') {
            current.arguments += event.delta.partial_json
          }
        }
      }
      if (event.type === 'message_delta') {
        if (event.delta?.stop_reason !== undefined) finishReason = mapStopReason(event.delta.stop_reason)
        if (event.usage !== undefined) {
          rawUsage = mergeAnthropicUsage(rawUsage, event.usage)
        }
      }
    }

    if (finishReason === undefined) {
      throw new LlmProviderError(
        'PROVIDER_ERROR',
        'anthropic stream ended without a stop reason',
      )
    }
    for (const call of [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call)) {
      yield { type: 'tool-call', callId: call.callId, name: call.name, arguments: call.arguments }
    }
    // 推理块按 content block 的 index 顺序作为完整块随 done 交出；空块与正文一样不写。
    const reasoning: ReasoningBlock[] = [...thoughts.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, thought]): ReasoningBlock => ({
        type: 'reasoning',
        text: thought.text,
        ...(thought.signature === undefined ? {} : { signature: thought.signature }),
      }))
      .filter((block) => block.text !== '')
    const usage = rawUsage === undefined ? undefined : usageFromAnthropic(rawUsage)
    yield {
      type: 'done',
      finishReason,
      ...(usage === undefined ? {} : { usage }),
      ...(reasoning.length === 0 ? {} : { reasoning }),
    }
  }
}

/**
 * 便捷构造 Anthropic provider。
 * @param options - key、base URL、API 版本、额外请求头与可注入的 fetch。
 * @returns 新的 provider。
 */
export function createAnthropicProvider(options: AnthropicOptions = {}): LlmProvider {
  return new AnthropicProvider(options)
}

/**
 * 由描述与调用方配置构造一个 Anthropic provider。
 *
 * 解析顺序：baseURL 取 `config.baseURL`、`ANTHROPIC_BASE_URL`、描述里的默认值；
 * apiKey 取 `options.apiKey`（宿主入口显式传入）、`config.apiKey`（配置面存下的
 * 凭据）、`config.apiKeyEnv` 指定的环境变量、描述里的第一个密钥环境变量；
 * `apiKeyEnv` 只当环境变量名用，密钥环境变量名同时传给 provider，用于缺 key 时
 * 的报错文本。`config.headers` 原样作为额外请求头，真正调用与模型发现都带上。
 * 配置合法性由 registry 的 `mountProvider()`/`configure()` 负责，
 * 这里不再重复校验。
 * @param input - 本次调用的 route 与当前生效的配置。
 * @param options - 显式 apiKey 与可注入的 fetch（测试用）。
 * @returns 为这次调用服务的 provider。
 */
export function createAnthropicProviderFromConfig(
  input: LlmProviderCreateInput,
  options: { apiKey?: string; fetch?: typeof fetch; descriptor?: LlmProviderDescriptor } = {},
): LlmProvider {
  // 与 OpenAI 侧同一条规则：默认 baseURL 与密钥环境变量名来自传进来的描述符，
  // 端点实例因此不会退回 api.anthropic.com。
  const descriptor = options.descriptor ?? anthropicDescriptor
  const apiKeyEnv = input.config.apiKeyEnv
    ?? descriptor.apiKeyEnv?.[0]
    ?? 'ANTHROPIC_API_KEY'
  const apiKey = options.apiKey ?? input.config.apiKey ?? firstEnv([apiKeyEnv])
  return createAnthropicProvider({
    apiKeyEnv,
    baseUrl: input.config.baseURL
      ?? firstEnv(descriptor.baseURLEnv)
      ?? descriptor.defaultBaseURL
      ?? 'https://api.anthropic.com',
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(input.config.headers === undefined ? {} : { headers: input.config.headers }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  })
}

/**
 * 向 Anthropic 端点探测它提供的模型（`GET {baseUrl}/v1/models`）。
 *
 * 认证用 `x-api-key` 与 `anthropic-version`；只读 `data[].id`，并把
 * `display_name` 作为 `label`；端点没有声明的事实（上下文窗口等）不补。
 * 缺 key、鉴权、限流、请求非法与端点错误都按可分类的 `LlmProviderError` 抛出。
 * 请求默认带 `timeoutMs`（10 秒）的超时；超时报 `PROVIDER_ERROR`，外部
 * 取消保持原样抛出。
 * @param options - key、base URL、API 版本、超时与可注入的 fetch。
 * @returns 冻结的模型元数据列表；端点返回空列表时就是空数组。
 */
export async function probeAnthropicModels(
  options: AnthropicModelProbeOptions = {},
): Promise<readonly LlmModelInfo[]> {
  const apiKeyEnv = options.apiKeyEnv ?? 'ANTHROPIC_API_KEY'
  const apiKey = options.apiKey ?? firstEnv([apiKeyEnv])
  if (apiKey === undefined || apiKey.trim() === '') {
    throw new LlmProviderError(
      'MISSING_CREDENTIAL',
      `anthropic api key is missing: set ${apiKeyEnv} or pass apiKey`,
    )
  }
  const doFetch = options.fetch ?? fetch
  const baseUrl = (options.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '')
  const version = options.version ?? '2023-06-01'
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  let response: Response
  try {
    response = await doFetch(`${baseUrl}/v1/models`, {
      method: 'GET',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': version,
        ...options.headers,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new LlmProviderError(
        'PROVIDER_ERROR',
        `anthropic model discovery timed out after ${timeoutMs}ms`,
      )
    }
    if (error instanceof Error && error.name === 'AbortError') throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new LlmProviderError('PROVIDER_ERROR', `anthropic model discovery failed: ${detail}`)
  }
  if (!response.ok) {
    const detail = await errorDetail(response)
    throw httpFailure(response.status, detail)
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new LlmProviderError(
      'PROVIDER_ERROR',
      `anthropic models response is not valid JSON: ${detail}`,
    )
  }
  return parseModelList(payload)
}

/**
 * 按当前配置探测 Anthropic 端点的模型列表。
 *
 * baseURL 与密钥环境变量的解析顺序与
 * {@link createAnthropicProviderFromConfig} 一致，因此探测和真正调用走同一个
 * 端点；`config.headers` 同样带上，网关要求的自定义头对发现也生效。
 * `options` 里的 apiKey、fetch 与 timeoutMs 只用于宿主固定 key、
 * 离线测试或调整探测超时。
 * @param input - 探测目标的路由（只有 provider）与当前生效的配置。
 * @param options - 显式 apiKey、可注入的 fetch（测试用）与探测超时。
 * @returns 冻结的模型元数据列表。
 */
export function probeAnthropicModelsFromConfig(
  input: LlmModelProbeInput,
  options: { apiKey?: string; fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<readonly LlmModelInfo[]> {
  const apiKeyEnv = input.config.apiKeyEnv
    ?? anthropicDescriptor.apiKeyEnv?.[0]
    ?? 'ANTHROPIC_API_KEY'
  const apiKey = options.apiKey ?? input.config.apiKey ?? firstEnv([apiKeyEnv])
  return probeAnthropicModels({
    apiKeyEnv,
    baseUrl: input.config.baseURL
      ?? firstEnv(anthropicDescriptor.baseURLEnv)
      ?? anthropicDescriptor.defaultBaseURL
      ?? 'https://api.anthropic.com',
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(input.config.headers === undefined ? {} : { headers: input.config.headers }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
}
