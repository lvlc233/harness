/**
 * DeepSeek provider：把 `@new-harness/llm` 的请求映射到 OpenAI 兼容的
 * `/chat/completions` 流式接口，再把 SSE 聚合成 llm 的 `StreamEvent`。
 *
 * 本包只做协议适配：不认识 agent、record、loop，也不做重试、限流或路由表。
 * API key 默认从 `DEEPSEEK_API_KEY` 读取，也可以显式传入。
 *
 * @module @new-harness/llm-deepseek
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
import type { DeepSeekOptions } from './types.ts'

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
 * 把一条 llm 消息映射成 OpenAI wire 消息。
 * @param message - 本地消息形状。
 * @returns 对应的 wire 消息。
 */
function toWireMessage(message: LlmMessage): WireMessage {
  if (message.role === 'tool') {
    return {
      role: 'tool',
      content: message.content,
      tool_call_id: message.toolCallId,
    }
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
 * 把工具声明映射成 OpenAI function 格式。
 * @param tool - 本地工具声明。
 * @returns wire 形状的 function 声明。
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
 * 把 OpenAI 的 finish_reason 归一到本地的三值。
 * @param reason - provider 给出的原因。
 * @returns 本地结束原因。
 */
function mapFinishReason(reason: string): FinishReason {
  if (reason === 'tool_calls') return 'tool-calls'
  if (reason === 'length') return 'length'
  return 'stop'
}

/**
 * 读取响应体并按 SSE 事件切分，产出每个事件的 data 文本。
 * @param body - fetch 的响应体。
 * @returns 逐个事件的 `data:` 内容（多行 data 用换行连接）。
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

/**
 * DeepSeek 的流式 provider 实现。
 */
export class DeepSeekProvider implements LlmProvider {
  readonly #apiKey: string | undefined
  readonly #apiKeyEnv: string
  readonly #baseUrl: string
  readonly #fetch: typeof fetch | undefined

  /**
   * @param options - key 来源、base URL 与可注入的 fetch。
   */
  constructor(options: DeepSeekOptions = {}) {
    this.#apiKey = options.apiKey
    this.#apiKeyEnv = options.apiKeyEnv ?? 'DEEPSEEK_API_KEY'
    this.#baseUrl = (options.baseUrl ?? 'https://api.deepseek.com').replace(/\/+$/, '')
    this.#fetch = options.fetch
  }

  /**
   * 发出一次流式请求并产出 llm 事件。
   * @param request - 本地请求。
   * @param signal - 取消信号。
   * @returns 流式事件：text-delta、tool-call、done。
   */
  async *stream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    const apiKey = this.#apiKey ?? process.env[this.#apiKeyEnv]
    if (apiKey === undefined || apiKey.trim() === '') {
      throw new Error(`deepseek api key is missing: set ${this.#apiKeyEnv} or pass apiKey`)
    }
    const doFetch = this.#fetch ?? fetch
    const response = await doFetch(`${this.#baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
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
      throw new Error(`deepseek request failed: HTTP ${response.status} ${detail.slice(0, 500)}`)
    }
    if (response.body === null) throw new Error('deepseek response has no body')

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
        // OpenAI 会在首个分片给 name，后续分片只给 arguments 增量。
        if (delta.function?.name !== undefined) current.name = delta.function.name
        if (delta.function?.arguments !== undefined) current.arguments += delta.function.arguments
        calls.set(delta.index, current)
      }
      if (typeof choice.finish_reason === 'string') finishReason = mapFinishReason(choice.finish_reason)
    }

    if (finishReason === undefined) throw new Error('deepseek stream ended without a finish reason')
    for (const call of [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call)) {
      yield { type: 'tool-call', callId: call.callId, name: call.name, arguments: call.arguments }
    }
    yield { type: 'done', finishReason, ...(usage === undefined ? {} : { usage }) }
  }
}

/**
 * 便捷构造一个 DeepSeek provider。
 * @param options - key 来源、base URL 与可注入的 fetch。
 * @returns 新的 provider 实例。
 */
export function createDeepSeekProvider(options: DeepSeekOptions = {}): LlmProvider {
  return new DeepSeekProvider(options)
}
