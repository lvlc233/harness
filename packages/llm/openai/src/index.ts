/**
 * 通用 OpenAI 兼容 provider：指向任意 `/chat/completions` 端点。
 *
 * 覆盖 OpenAI、Ollama、vLLM、LM Studio 等；base URL、key 环境变量、额外
 * 请求头都可配置。只做协议适配，不认识 agent、record、loop。
 *
 * @module @new-harness/llm-openai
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
  ResolvedChatRequest,
  StreamEvent,
  ToolSchema,
} from '@new-harness/llm'
import type { OpenAICompatibleOptions, OpenAIModelProbeOptions } from './types.ts'

export * from './types.ts'

/** 模型探测的默认超时；端点不回话时不无限等下去。 */
const DEFAULT_PROBE_TIMEOUT_MS = 10_000

/**
 * OpenAI 兼容 provider 的静态描述。
 *
 * 不列任何模型：模型由端点决定，目录由注册表的 `refreshModels()` 向端点发现
 * 后缓存。`probeModels` 让 `ctx.llm.refreshModels('openai')` 问一次端点实际
 * 可用的模型。
 */
export const openAIDescriptor: LlmProviderDescriptor = Object.freeze({
  id: 'openai',
  label: 'OpenAI 兼容',
  settingsKey: 'llm.openai',
  defaultBaseURL: 'https://api.openai.com/v1',
  baseURLEnv: Object.freeze(['OPENAI_BASE_URL']),
  apiKeyEnv: Object.freeze(['OPENAI_API_KEY']),
  probeModels: (input: LlmModelProbeInput) => probeOpenAIModelsFromConfig(input),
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
 * @param name - 错误消息里的 provider 名。
 * @param status - HTTP 状态码。
 * @param detail - 响应正文（调用方已截断）。
 * @returns 带稳定失败码的错误。
 */
function httpFailure(name: string, status: number, detail: string): LlmProviderError {
  const suffix = detail === '' ? '' : ` ${detail}`
  const message = `${name} request failed: HTTP ${status}${suffix}`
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
 * 把 fetch 抛出的失败摊平成一行。
 *
 * `fetch failed` 本身不含原因；建连超时、DNS 失败、连接复位都在 `cause` 里
 * （undici 用 `UND_ERR_*`，系统错误用 `E*`）。多个地址都失败时 cause 是
 * `AggregateError`，逐条展开，不合并成一个泛称。
 * @param error - fetch 抛出的错误。
 * @returns 错误消息加 cause 的 code 与描述。
 */
function networkFailureDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  if (error.cause === undefined) return error.message
  const causes = error.cause instanceof AggregateError ? [...error.cause.errors] : [error.cause]
  const details = causes.map(describeNetworkCause).filter((detail) => detail !== '')
  return details.length === 0 ? error.message : `${error.message}: ${details.join('; ')}`
}

/**
 * 描述一条网络失败原因；带 code 才能在轨迹里区分超时、DNS 与复位。
 * @param cause - `error.cause` 里的一项。
 * @returns `CODE message` 形式；无法识别时为空串。
 */
function describeNetworkCause(cause: unknown): string {
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code
    return typeof code === 'string' && code !== '' ? `${code} ${cause.message}` : cause.message
  }
  return typeof cause === 'string' ? cause : ''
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
 * 读一个非负数字；不是有限数或为负时按未声明处理。
 * @param value - 载荷里的原值。
 * @returns 该值，或 undefined。
 */
function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * 读一个正整数；别的形状按未声明处理。
 * @param value - 载荷里的原值。
 * @returns 该值，或 undefined。
 */
function positiveInt(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) > 0 ? (value as number) : undefined
}

/**
 * 读一层对象的属性；不是对象时返回 undefined。
 * @param value - 载荷里的原值。
 * @param key - 属性名。
 * @returns 该属性，或 undefined。
 */
function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') return undefined
  return (value as Record<string, unknown>)[key]
}

/**
 * 解析 `/models` 响应里的一个条目。
 *
 * 只读 OpenAI 兼容端点上真有的事实：`id` 必有，其余按端点声明取——`name` 作展示名，
 * `limit.context` / `limit.output` 作上下文与输出上限，`cost.text.*.price` 作价格，
 * `capabilities.reasoning.effort` 作推理档位，`modalities.input` 里有 `image/*`
 * 才声明可看图。端点是能直接跑的 chat 端点，`type` 声明为 embedding 的模型
 * （向量模型）不是对话目标，直接丢掉，不进目录。
 * @param entry - `data[]` 里的一项。
 * @returns 模型元数据；缺 id 或是向量模型时为 undefined。
 */
function parseModelEntry(entry: unknown): LlmModelInfo | undefined {
  const id = field(entry, 'id')
  if (typeof id !== 'string' || id.trim() === '') return undefined
  if (field(entry, 'type') === 'embedding') return undefined
  const name = field(entry, 'name')
  const limit = field(entry, 'limit')
  const cost = field(field(entry, 'cost'), 'text')
  const effort = field(field(field(entry, 'capabilities'), 'reasoning'), 'effort')
  const modalities = field(field(entry, 'modalities'), 'input')
  const efforts = Array.isArray(effort)
    ? effort
      .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
      .map((value) => Object.freeze({ id: value }))
    : []
  const seesImage = Array.isArray(modalities)
    && modalities.some((value) => typeof value === 'string' && value.startsWith('image/'))
  return Object.freeze({
    id,
    ...(typeof name === 'string' && name.trim() !== '' ? { label: name } : {}),
    ...(positiveInt(field(limit, 'context')) === undefined
      ? {}
      : { contextWindow: positiveInt(field(limit, 'context')) }),
    ...(positiveInt(field(limit, 'output')) === undefined
      ? {}
      : { maxOutputTokens: positiveInt(field(limit, 'output')) }),
    ...(efforts.length === 0 ? {} : { reasoningEfforts: Object.freeze(efforts) }),
    ...(seesImage ? { inputModalities: Object.freeze(['text', 'image'] as const) } : {}),
    ...(nonNegative(field(field(cost, 'input'), 'price')) === undefined
      ? {}
      : { priceIn: nonNegative(field(field(cost, 'input'), 'price')) }),
    ...(nonNegative(field(field(cost, 'output'), 'price')) === undefined
      ? {}
      : { priceOut: nonNegative(field(field(cost, 'output'), 'price')) }),
  })
}

/**
 * 解析 `/models` 响应，保留可以对话的模型。
 * @param payload - 解析后的 JSON。
 * @param name - 错误消息里的 provider 名。
 * @returns 冻结的模型元数据列表。
 */
function parseModelList(payload: unknown, name: string): readonly LlmModelInfo[] {
  const data = (payload as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) {
    throw new LlmProviderError('PROVIDER_ERROR', `${name} models response has no data array`)
  }
  const models: LlmModelInfo[] = []
  for (const entry of data) {
    const model = parseModelEntry(entry)
    if (model !== undefined) models.push(model)
  }
  return Object.freeze(models)
}

/** OpenAI 兼容的多模态正文片段。 */
type WireContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }

/** OpenAI 兼容的 wire 消息。 */
interface WireMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string | null | readonly WireContentPart[]
  /** 思考模式要求回传的推理正文；只有打开 `replayReasoning` 的 provider 才写。 */
  readonly reasoning_content?: string
  readonly tool_calls?: readonly {
    readonly id: string
    readonly type: 'function'
    readonly function: { readonly name: string; readonly arguments: string }
  }[]
  readonly tool_call_id?: string
}

/** OpenAI 兼容流式 delta 里的一个内容 part（部分兼容端点会返回数组形态）。 */
interface WireDeltaPart {
  readonly type?: string
  readonly text?: string
  readonly image_url?: { readonly url?: string }
}

/** OpenAI 兼容端点的 usage 形状；OpenAI 与 DeepSeek 的缓存在不同字段里。 */
interface WireUsage {
  readonly prompt_tokens?: number
  readonly completion_tokens?: number
  /** DeepSeek：命中的提示缓存 token。 */
  readonly prompt_cache_hit_tokens?: number
  /** DeepSeek：未命中的提示缓存 token。 */
  readonly prompt_cache_miss_tokens?: number
  /** OpenAI：prompt_tokens_details.cached_tokens 是命中缓存的输入 token。 */
  readonly prompt_tokens_details?: { readonly cached_tokens?: number }
}

/** OpenAI 兼容的流式 chunk。 */
interface WireChunk {
  readonly choices?: readonly {
    readonly delta?: {
      readonly content?: string | null | readonly WireDeltaPart[]
      /** 部分兼容端点（DeepSeek 等）把推理正文放在这里；不回传 wire。 */
      readonly reasoning_content?: string | null
      readonly tool_calls?: readonly {
        readonly index: number
        readonly id?: string
        readonly function?: { readonly name?: string; readonly arguments?: string }
      }[]
    }
    readonly finish_reason?: string | null
  }[]
  readonly usage?: WireUsage | null
}

/**
 * 合并多次 usage chunk：有的兼容端点分块上报，后面只带输出字段。
 * @param previous - 已累计的原始 usage。
 * @param raw - 本 chunk 的原始 usage。
 * @returns 合并后的原始 usage。
 */
function mergeWireUsage(previous: WireUsage | undefined, raw: WireUsage): WireUsage {
  const next: { -readonly [K in keyof WireUsage]: WireUsage[K] } = { ...(previous ?? {}) }
  if (raw.prompt_tokens !== undefined) next.prompt_tokens = raw.prompt_tokens
  if (raw.completion_tokens !== undefined) next.completion_tokens = raw.completion_tokens
  if (raw.prompt_cache_hit_tokens !== undefined) next.prompt_cache_hit_tokens = raw.prompt_cache_hit_tokens
  if (raw.prompt_cache_miss_tokens !== undefined) next.prompt_cache_miss_tokens = raw.prompt_cache_miss_tokens
  if (raw.prompt_tokens_details !== undefined) next.prompt_tokens_details = raw.prompt_tokens_details
  return next
}

/** 取非负有限数字；其他值当没有，不用 0 冒充。 */
function nonNegativeNumberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * 把 wire usage 归一成 LlmUsage：inputTokens 始终是总提示 token，包含缓存读。
 * 只有回执真的带了缓存字段才写 cacheReadTokens；字段缺席不补 0。
 * @param raw - 合并后的原始 usage。
 * @returns 归一后的用量。
 */
function usageFromWire(raw: WireUsage): LlmUsage {
  const prompt = nonNegativeNumberOf(raw.prompt_tokens)
  const hit = nonNegativeNumberOf(raw.prompt_cache_hit_tokens)
  const miss = nonNegativeNumberOf(raw.prompt_cache_miss_tokens)
  const details = raw.prompt_tokens_details !== null && typeof raw.prompt_tokens_details === 'object'
    ? raw.prompt_tokens_details
    : undefined
  const openaiCached = nonNegativeNumberOf(details?.cached_tokens)
  const inputTokens = prompt ?? ((hit ?? 0) + (miss ?? 0))
  const cacheReadTokens = openaiCached !== undefined
    ? Math.min(openaiCached, inputTokens)
    : hit !== undefined
      ? Math.min(hit, inputTokens)
      : undefined
  return {
    inputTokens,
    outputTokens: nonNegativeNumberOf(raw.completion_tokens) ?? 0,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
  }
}

/**
 * 解析 `data:<mediaType>;base64,<data>` 形态的图片 URL。
 *
 * 只有 base64 data URL 能变成 `image` 事件：远端 URL 需要额外抓取，不属于本
 * 适配器的职责，因此显式报错而不是静默丢掉图片。
 * @param url - content part 里的图片 URL。
 * @returns MIME 与 base64 字节。
 */
function imageFromDataUrl(url: string | undefined): { readonly mediaType: string; readonly data: string } {
  const match = typeof url === 'string' ? /^data:([^;,]+);base64,(.+)$/.exec(url) : null
  if (match === null) {
    throw new LlmProviderError(
      'PROVIDER_ERROR',
      'openai image part must be a base64 data URL',
    )
  }
  return { mediaType: match[1]!, data: match[2]! }
}

/**
 * 造一个「请求非法」的稳定失败。
 * @param reason - 人类可读的说明。
 * @returns 带 `INVALID_REQUEST` 码的错误。
 */
function invalidContent(reason: string): LlmProviderError {
  return new LlmProviderError('INVALID_REQUEST', `openai invalid request: ${reason}`)
}

/**
 * 把正文块数组翻成 OpenAI 的 content parts。
 *
 * 字符串正文不走这里，保持原来的字符串形状与请求字节；块数组逐块映射，
 * 图片只在 user 消息上合法（`image_url` 的 data URL 形式）。
 * @param blocks - 消息正文块数组。
 * @param role - 该消息的角色，用于判定与错误消息。
 * @returns wire 正文片段。
 */
function toWireContentParts(
  blocks: readonly ContentBlock[],
  role: LlmRole,
): readonly WireContentPart[] {
  if (blocks.length === 0) throw invalidContent('content blocks must not be empty')
  return blocks.map((block): WireContentPart => {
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
        type: 'image_url',
        image_url: { url: `data:${inline.mediaType};base64,${inline.data}` },
      }
    }
    // 文件不解析字节：wire 上只留确定性文本占位，任何角色都不报错。
    if (block.type === 'file') return { type: 'text', text: filePlaceholderText(block) }
    throw invalidContent(`unsupported content block type "${(block as { type: string }).type}"`)
  })
}

/**
 * 把正文压成纯文本：字符串原样，块数组里的图片换成确定性占位文本。
 *
 * system、tool 与带工具调用的 assistant 在 wire 上只收字符串，base64 不能塞给
 * 这些角色；图片换成 `imagePlaceholderText()` 的文本，而不是报错或悄悄丢掉。
 * user 的图片走 {@link toWireContentParts}，不受这里影响。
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
      // 推理正文不混进 content：需要的 provider 由 reasoningText() 单独取成
      // reasoning_content，其它角色出现它说明历史拼错了。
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
 * 取出一段正文里的推理文本。
 *
 * 只有 assistant 消息能带推理块；字符串正文没有推理文本，返回空串。块数组按
 * 原顺序拼接，不做裁剪——思考模式要求回传的就是当时产出的那份文本。
 * @param content - 消息正文。
 * @returns 推理文本；没有推理块时是空串。
 */
function reasoningText(content: LlmContent): string {
  if (typeof content === 'string') return ''
  let text = ''
  for (const block of content) {
    if (block.type === 'reasoning') text += block.text
  }
  return text
}

/**
 * 把一条 llm 消息映射成 wire 消息。
 * @param message - 本地消息。
 * @param replayReasoning - 是否把 assistant 的推理块作为 `reasoning_content` 回传。
 * @returns wire 消息。
 */
function toWireMessage(message: LlmMessage, replayReasoning: boolean): WireMessage {
  const reasoning = replayReasoning && message.role === 'assistant'
    ? reasoningText(message.content)
    : ''
  const reasoningField = reasoning === '' ? {} : { reasoning_content: reasoning }
  if (message.role === 'tool') {
    return {
      role: 'tool',
      content: textContent(message.content, message.role),
      tool_call_id: message.toolCallId,
    }
  }
  if (message.role === 'assistant' && message.toolCalls !== undefined && message.toolCalls.length > 0) {
    const text = textContent(message.content, message.role)
    return {
      role: 'assistant',
      content: text === '' ? null : text,
      ...reasoningField,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.callId,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      })),
    }
  }
  if (message.role === 'user') {
    return {
      role: 'user',
      content: typeof message.content === 'string'
        ? message.content
        : toWireContentParts(message.content, message.role),
    }
  }
  return { role: message.role, content: textContent(message.content, message.role), ...reasoningField }
}

/**
 * 把工具声明映射成 function 格式。
 * @param tool - 工具声明。
 * @returns wire 工具。
 */
function toWireTool(tool: ToolSchema): {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description: string
    readonly parameters: Record<string, unknown>
  }
} {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }
}

/**
 * 把“必须调用指定工具”译成 wire 上的 `tool_choice`。
 *
 * 语义上只有一种：这次调用不许不调工具。但 OpenAI 协议的两种写法覆盖面不同——
 * 具名写法（`{type:'function', function:{name}}`）是后加的，不少网关与
 * 兼容层只认字符串形式，会以“Invalid value for 'tool_choice'”整个请求拒掉。
 * 只带一个工具时，`required` 与具名写法完全等价（清单里就它一个，必须调它），
 * 所以单工具一律用 `required`：同一件事里挑覆盖面最广的编码，而不是加一层
 * 探测或降级。
 * @param request - 本次调用。
 * @returns 要并进请求体的字段；不需要时为空对象。
 */
function toolChoiceOf(request: ResolvedChatRequest): Record<string, unknown> {
  if (request.toolChoice === undefined) return {}
  const single = request.tools?.length === 1 && request.tools[0]?.name === request.toolChoice.name
  if (single) return { tool_choice: 'required' }
  return { tool_choice: { type: 'function', function: { name: request.toolChoice.name } } }
}

/**
 * 归一 finish_reason。
 * @param reason - provider 原因。
 * @returns 本地原因。
 */
function mapFinishReason(reason: string): FinishReason {
  if (reason === 'tool_calls') return 'tool-calls'
  if (reason === 'length') return 'length'
  return 'stop'
}

/**
 * 读取响应体的 SSE data。
 * @param body - 响应体。
 * @returns 每个事件的 data。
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

/** 通用 OpenAI 兼容流式 provider。 */
export class OpenAICompatibleProvider implements LlmProvider {
  readonly #apiKey: string | undefined
  readonly #apiKeyEnv: string
  readonly #baseUrl: string
  readonly #fetch: typeof fetch | undefined
  readonly #headers: Readonly<Record<string, string>>
  readonly #name: string
  readonly #replayReasoning: boolean

  /**
   * @param options - key、base URL、请求头与可注入的 fetch。
   */
  constructor(options: OpenAICompatibleOptions) {
    this.#apiKey = options.apiKey
    this.#apiKeyEnv = options.apiKeyEnv ?? 'OPENAI_API_KEY'
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.#fetch = options.fetch
    this.#headers = options.headers ?? {}
    this.#name = options.name ?? 'openai-compatible'
    this.#replayReasoning = options.replayReasoning === true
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
        `${this.#name} api key is missing: set ${this.#apiKeyEnv} or pass apiKey`,
      )
    }
    const doFetch = this.#fetch ?? fetch
    // 消息映射放在 fetch 之前：非法内容块要以 INVALID_REQUEST 报出来，
    // 不能被下面的网络错误分支改成 PROVIDER_ERROR。
    const messages = request.messages.map((message) => toWireMessage(message, this.#replayReasoning))
    let response: Response
    try {
      response = await doFetch(`${this.#baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          ...this.#headers,
        },
        body: JSON.stringify({
          model: request.route.model,
          messages,
          ...(request.tools === undefined || request.tools.length === 0
            ? {}
            : { tools: request.tools.map(toWireTool) }),
          ...toolChoiceOf(request),
          ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          // 推理力度只在调用方给出时才出现在 wire 上；语义由端点解释。
          ...(request.reasoningEffort === undefined ? {} : { reasoning_effort: request.reasoningEffort }),
          // 停止序列同样只在调用方给出时透传；注册表已保证它是非空字符串数组。
          ...(request.stop === undefined ? {} : { stop: request.stop }),
          stream: true,
          stream_options: { include_usage: true },
        }),
        signal,
      })
    } catch (error) {
      // 取消保持原样抛出，交给注册表落成 aborted；网络错误归为端点错误，
      // 原因带上 cause 的 code，轨迹才能区分建连超时、DNS 失败与连接复位。
      if (error instanceof Error && error.name === 'AbortError') throw error
      throw new LlmProviderError('PROVIDER_ERROR', `${this.#name} request failed: ${networkFailureDetail(error)}`)
    }
    if (!response.ok) {
      const detail = await errorDetail(response)
      throw httpFailure(this.#name, response.status, detail)
    }
    if (response.body === null) {
      throw new LlmProviderError('PROVIDER_ERROR', `${this.#name} response has no body`)
    }

    const calls = new Map<number, { callId: string; name: string; arguments: string }>()
    // 推理正文按到达顺序累积成块；兼容端点只给文本、没有 signature。
    let reasoningContent = ''
    let finishReason: FinishReason | undefined
    let wireUsage: WireUsage | undefined

    for await (const data of sseData(response.body)) {
      if (data === '[DONE]') break
      let chunk: WireChunk
      try {
        chunk = JSON.parse(data) as WireChunk
      } catch {
        throw new LlmProviderError(
          'PROVIDER_ERROR',
          `${this.#name} stream contained a malformed SSE event`,
        )
      }
      if (chunk.usage !== null && chunk.usage !== undefined) {
        wireUsage = mergeWireUsage(wireUsage, chunk.usage)
      }
      const choice = chunk.choices?.[0]
      if (choice === undefined) continue
      if (typeof choice.delta?.reasoning_content === 'string' && choice.delta.reasoning_content !== '') {
        reasoningContent += choice.delta.reasoning_content
      }
      const content = choice.delta?.content
      if (typeof content === 'string' && content !== '') {
        yield { type: 'text-delta', text: content }
      } else if (Array.isArray(content)) {
        // 部分 OpenAI 兼容端点把回复 content 返回成 parts 数组：文本照常发
        // text-delta，图片发 image 事件（由 loop 存成附件引用）。
        for (const part of content) {
          if (part?.type === 'text' && typeof part.text === 'string' && part.text !== '') {
            yield { type: 'text-delta', text: part.text }
          } else if (part?.type === 'image_url') {
            const image = imageFromDataUrl(part.image_url?.url)
            yield { type: 'image', mediaType: image.mediaType, data: image.data }
          }
        }
      }
      for (const delta of choice.delta?.tool_calls ?? []) {
        const current = calls.get(delta.index) ?? { callId: `call-${delta.index}`, name: '', arguments: '' }
        if (delta.id !== undefined) current.callId = delta.id
        if (delta.function?.name !== undefined) current.name = delta.function.name
        if (delta.function?.arguments !== undefined) current.arguments += delta.function.arguments
        calls.set(delta.index, current)
      }
      if (typeof choice.finish_reason === 'string') finishReason = mapFinishReason(choice.finish_reason)
    }

    if (finishReason === undefined) {
      throw new LlmProviderError(
        'PROVIDER_ERROR',
        `${this.#name} stream ended without a finish reason`,
      )
    }
    for (const call of [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call)) {
      yield { type: 'tool-call', callId: call.callId, name: call.name, arguments: call.arguments }
    }
    // 推理内容作为完整块随 done 交出；没有内容时不写空块。
    const usage = wireUsage === undefined ? undefined : usageFromWire(wireUsage)
    yield {
      type: 'done',
      finishReason,
      ...(usage === undefined ? {} : { usage }),
      ...(reasoningContent === ''
        ? {}
        : { reasoning: [{ type: 'reasoning' as const, text: reasoningContent }] }),
    }
  }
}

/**
 * 便捷构造通用 provider。
 * @param options - key、base URL、请求头与 fetch。
 * @returns provider。
 */
export function createOpenAICompatibleProvider(options: OpenAICompatibleOptions): LlmProvider {
  return new OpenAICompatibleProvider(options)
}

/**
 * 由描述与调用方配置构造一个 OpenAI 兼容 provider。
 *
 * 解析顺序：baseURL 取 `config.baseURL`、`OPENAI_BASE_URL`、描述里的默认值；
 * apiKey 取 `options.apiKey`（宿主入口显式传入）、`config.apiKey`（配置面存下的
 * 凭据）、`config.apiKeyEnv` 指定的环境变量、描述里的第一个密钥环境变量。
 * `apiKeyEnv` 只当环境变量名用；密钥环境变量名同时传给 provider，用于缺 key 时
 * 的报错文本。`config.headers` 原样作为额外请求头，真正调用与模型发现都带上。
 * 配置合法性由 registry 的 `mountProvider()`/`configure()` 负责，这里不再重复校验。
 * @param input - 本次调用的 route 与当前生效的配置。
 * @param options - 显式 apiKey 与可注入的 fetch（测试用）。
 * @returns 为这次调用服务的 provider。
 */
export function createOpenAIProviderFromConfig(
  input: LlmProviderCreateInput,
  options: { apiKey?: string; fetch?: typeof fetch; descriptor?: LlmProviderDescriptor } = {},
): LlmProvider {
  // 预设与端点实例共用一个实现：默认 baseURL、密钥环境变量名与错误信息里的名字
  // 都从传进来的描述符取，端点因此不会悄悄继承 api.openai.com 或 OPENAI_API_KEY。
  const descriptor = options.descriptor ?? openAIDescriptor
  const apiKeyEnv = input.config.apiKeyEnv ?? descriptor.apiKeyEnv?.[0] ?? 'OPENAI_API_KEY'
  const apiKey = options.apiKey ?? input.config.apiKey ?? firstEnv([apiKeyEnv])
  return createOpenAICompatibleProvider({
    apiKeyEnv,
    baseUrl: input.config.baseURL
      ?? firstEnv(descriptor.baseURLEnv)
      ?? descriptor.defaultBaseURL
      ?? 'https://api.openai.com/v1',
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(input.config.headers === undefined ? {} : { headers: input.config.headers }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    name: descriptor.id,
  })
}

/**
 * 向 OpenAI 兼容端点探测它提供的模型（`GET {baseUrl}/models`）。
 *
 * 只读 `data[].id`，不补上下文窗口、输出上限等端点没有声明的事实；缺 key、
 * 鉴权、限流、请求非法与端点错误都按可分类的 `LlmProviderError` 抛出。
 * 请求默认带 `timeoutMs`（10 秒）的超时；超时报 `PROVIDER_ERROR`，外部
 * 取消保持原样抛出，网络错误归为 `PROVIDER_ERROR`。
 * @param options - key 来源、base URL、额外请求头、超时与可注入的 fetch。
 * @returns 冻结的模型元数据列表；端点返回空列表时就是空数组。
 */
export async function probeOpenAIModels(
  options: OpenAIModelProbeOptions,
): Promise<readonly LlmModelInfo[]> {
  const name = options.name ?? 'openai-compatible'
  const apiKeyEnv = options.apiKeyEnv ?? 'OPENAI_API_KEY'
  const apiKey = options.apiKey ?? firstEnv([apiKeyEnv])
  if (apiKey === undefined || apiKey.trim() === '') {
    throw new LlmProviderError(
      'MISSING_CREDENTIAL',
      `${name} api key is missing: set ${apiKeyEnv} or pass apiKey`,
    )
  }
  const doFetch = options.fetch ?? fetch
  const baseUrl = options.baseUrl.replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  let response: Response
  try {
    response = await doFetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...options.headers,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new LlmProviderError(
        'PROVIDER_ERROR',
        `${name} model discovery timed out after ${timeoutMs}ms`,
      )
    }
    if (error instanceof Error && error.name === 'AbortError') throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new LlmProviderError('PROVIDER_ERROR', `${name} model discovery failed: ${detail}`)
  }
  if (!response.ok) {
    const detail = await errorDetail(response)
    throw httpFailure(name, response.status, detail)
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new LlmProviderError(
      'PROVIDER_ERROR',
      `${name} models response is not valid JSON: ${detail}`,
    )
  }
  return parseModelList(payload, name)
}

/**
 * 按当前配置探测 OpenAI 兼容端点的模型列表。
 *
 * baseURL 与密钥环境变量的解析顺序与
 * {@link createOpenAIProviderFromConfig} 完全一致，因此探测和真正调用走的是
 * 同一个端点；`config.headers` 同样带上，网关要求的自定义头对发现也生效。
 * `options` 里的 apiKey、fetch 与 timeoutMs 只用于宿主固定 key、离线测试或调整
 * 探测超时。
 * @param input - 探测目标的路由（只有 provider）与当前生效的配置。
 * @param options - 显式 apiKey、可注入的 fetch（测试用）与探测超时。
 * @returns 冻结的模型元数据列表。
 */
export function probeOpenAIModelsFromConfig(
  input: LlmModelProbeInput,
  options: { apiKey?: string; fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<readonly LlmModelInfo[]> {
  const apiKeyEnv = input.config.apiKeyEnv ?? openAIDescriptor.apiKeyEnv?.[0] ?? 'OPENAI_API_KEY'
  const apiKey = options.apiKey ?? input.config.apiKey ?? firstEnv([apiKeyEnv])
  return probeOpenAIModels({
    apiKeyEnv,
    baseUrl: input.config.baseURL
      ?? firstEnv(openAIDescriptor.baseURLEnv)
      ?? openAIDescriptor.defaultBaseURL
      ?? 'https://api.openai.com/v1',
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(input.config.headers === undefined ? {} : { headers: input.config.headers }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    name: 'openai',
  })
}
