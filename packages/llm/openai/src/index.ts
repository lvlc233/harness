/**
 * 通用 OpenAI 兼容 provider：指向任意 `/chat/completions` 端点。
 *
 * 覆盖 OpenAI、Ollama、vLLM、LM Studio 等；base URL、key 环境变量、额外
 * 请求头都可配置。只做协议适配，不认识 agent、record、loop。
 *
 * @module @new-harness/llm-openai
 */

import type {
  ChatRequest,
  FinishReason,
  LlmMessage,
  LlmProvider,
  LlmUsage,
  StreamEvent,
  ToolSchema,
} from '@new-harness/llm'
import type { OpenAICompatibleOptions } from './types.ts'

export * from './types.ts'

/** OpenAI 兼容的 wire 消息。 */
interface WireMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string | null
  readonly tool_calls?: readonly {
    readonly id: string
    readonly type: 'function'
    readonly function: { readonly name: string; readonly arguments: string }
  }[]
  readonly tool_call_id?: string
}

/** OpenAI 兼容的流式 chunk。 */
interface WireChunk {
  readonly choices?: readonly {
    readonly delta?: {
      readonly content?: string | null
      readonly tool_calls?: readonly {
        readonly index: number
        readonly id?: string
        readonly function?: { readonly name?: string; readonly arguments?: string }
      }[]
    }
    readonly finish_reason?: string | null
  }[]
  readonly usage?: { readonly prompt_tokens?: number; readonly completion_tokens?: number }
}

/**
 * 把一条 llm 消息映射成 wire 消息。
 * @param message - 本地消息。
 * @returns wire 消息。
 */
function toWireMessage(message: LlmMessage): WireMessage {
  if (message.role === 'tool') {
    return { role: 'tool', content: message.content, tool_call_id: message.toolCallId }
  }
  if (message.role === 'assistant' && message.toolCalls !== undefined && message.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: message.content === '' ? null : message.content,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.callId,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      })),
    }
  }
  return { role: message.role, content: message.content }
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
      throw new Error(`${this.#name} api key is missing: set ${this.#apiKeyEnv} or pass apiKey`)
    }
    const doFetch = this.#fetch ?? fetch
    const response = await doFetch(`${this.#baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...this.#headers,
      },
      body: JSON.stringify({
        model: request.route.model,
        messages: request.messages.map(toWireMessage),
        ...(request.tools === undefined || request.tools.length === 0
          ? {}
          : { tools: request.tools.map(toWireTool) }),
        ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`${this.#name} request failed: HTTP ${response.status} ${detail.slice(0, 500)}`)
    }
    if (response.body === null) throw new Error(`${this.#name} response has no body`)

    const calls = new Map<number, { callId: string; name: string; arguments: string }>()
    let finishReason: FinishReason | undefined
    let usage: LlmUsage | undefined

    for await (const data of sseData(response.body)) {
      if (data === '[DONE]') break
      let chunk: WireChunk
      try {
        chunk = JSON.parse(data) as WireChunk
      } catch {
        continue
      }
      if (chunk.usage !== null && chunk.usage !== undefined) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
        }
      }
      const choice = chunk.choices?.[0]
      if (choice === undefined) continue
      const content = choice.delta?.content
      if (typeof content === 'string' && content !== '') {
        yield { type: 'text-delta', text: content }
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

    if (finishReason === undefined) throw new Error(`${this.#name} stream ended without a finish reason`)
    for (const call of [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call)) {
      yield { type: 'tool-call', callId: call.callId, name: call.name, arguments: call.arguments }
    }
    yield { type: 'done', finishReason, ...(usage === undefined ? {} : { usage }) }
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
