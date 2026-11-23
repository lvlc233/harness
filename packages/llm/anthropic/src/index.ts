/**
 * Anthropic provider：把 llm 请求映射到 Messages API 的流式 SSE。
 *
 * 只做协议适配：system 消息拆成顶层 `system`，tool 结果映射成
 * `tool_result` block，`tool_use` 增量聚合成 `tool-call` 事件。不认识
 * agent、record、loop。
 *
 * @module @new-harness/llm-anthropic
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
import type { AnthropicOptions } from './types.ts'

export * from './types.ts'

/** Anthropic 的 content block。 */
type WireBlock =
  | { readonly type: 'text'; readonly text: string }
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
  readonly message?: {
    readonly usage?: { readonly input_tokens?: number; readonly output_tokens?: number }
  }
  readonly index?: number
  readonly content_block?: {
    readonly type?: string
    readonly id?: string
    readonly name?: string
  }
  readonly delta?: {
    readonly type?: string
    readonly text?: string
    readonly partial_json?: string
    readonly stop_reason?: string | null
  }
  readonly usage?: { readonly input_tokens?: number; readonly output_tokens?: number }
}

/**
 * 把本地消息转成 Anthropic 的 system 与 messages。
 * @param messages - 本地消息。
 * @returns system 文本与 wire 消息。
 */
function toWire(messages: readonly LlmMessage[]): { system: string; messages: WireMessage[] } {
  const system: string[] = []
  const wire: WireMessage[] = []
  for (const message of messages) {
    if (message.role === 'system') {
      system.push(message.content)
      continue
    }
    if (message.role === 'tool') {
      const block: WireBlock = {
        type: 'tool_result',
        tool_use_id: message.toolCallId ?? '',
        content: message.content,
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
      const blocks: WireBlock[] = []
      if (message.content.length > 0) blocks.push({ type: 'text', text: message.content })
      for (const call of message.toolCalls ?? []) {
        let input: unknown = {}
        try {
          input = JSON.parse(call.arguments === '' ? '{}' : call.arguments) as unknown
        } catch {
          input = {}
        }
        blocks.push({ type: 'tool_use', id: call.callId, name: call.name, input })
      }
      wire.push({ role: 'assistant', content: blocks.length === 0 ? message.content : blocks })
      continue
    }
    wire.push({ role: 'user', content: message.content })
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

  /**
   * @param options - key、base URL、API 版本与可注入的 fetch。
   */
  constructor(options: AnthropicOptions = {}) {
    this.#apiKey = options.apiKey
    this.#apiKeyEnv = options.apiKeyEnv ?? 'ANTHROPIC_API_KEY'
    this.#baseUrl = (options.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '')
    this.#version = options.version ?? '2023-06-01'
    this.#fetch = options.fetch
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
      throw new Error(`anthropic api key is missing: set ${this.#apiKeyEnv} or pass apiKey`)
    }
    const doFetch = this.#fetch ?? fetch
    const { system, messages } = toWire(request.messages)
    const response = await doFetch(`${this.#baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': this.#version,
      },
      body: JSON.stringify({
        model: request.route.model,
        max_tokens: request.maxTokens ?? 4096,
        ...(system.length === 0 ? {} : { system }),
        messages,
        ...(request.tools === undefined || request.tools.length === 0
          ? {}
          : { tools: request.tools.map(toWireTool) }),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        stream: true,
      }),
      signal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`anthropic request failed: HTTP ${response.status} ${detail.slice(0, 500)}`)
    }
    if (response.body === null) throw new Error('anthropic response has no body')

    const calls = new Map<number, { callId: string; name: string; arguments: string }>()
    let finishReason: FinishReason | undefined
    let usage: LlmUsage | undefined

    for await (const data of sseData(response.body)) {
      let event: WireEvent
      try {
        event = JSON.parse(data) as WireEvent
      } catch {
        continue
      }
      if (event.type === 'error') throw new Error('anthropic stream returned an error event')
      if (event.type === 'message_start' && event.message?.usage !== undefined) {
        usage = {
          inputTokens: event.message.usage.input_tokens ?? 0,
          outputTokens: event.message.usage.output_tokens ?? 0,
        }
      }
      if (event.type === 'content_block_start' && event.index !== undefined) {
        if (event.content_block?.type === 'tool_use') {
          calls.set(event.index, {
            callId: event.content_block.id ?? `call-${event.index}`,
            name: event.content_block.name ?? '',
            arguments: '',
          })
        }
      }
      if (event.type === 'content_block_delta') {
        if (event.delta?.type === 'text_delta' && typeof event.delta.text === 'string' && event.delta.text !== '') {
          yield { type: 'text-delta', text: event.delta.text }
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
          usage = {
            inputTokens: event.usage.input_tokens ?? usage?.inputTokens ?? 0,
            outputTokens: event.usage.output_tokens ?? usage?.outputTokens ?? 0,
          }
        }
      }
    }

    if (finishReason === undefined) throw new Error('anthropic stream ended without a stop reason')
    for (const call of [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call)) {
      yield { type: 'tool-call', callId: call.callId, name: call.name, arguments: call.arguments }
    }
    yield { type: 'done', finishReason, ...(usage === undefined ? {} : { usage }) }
  }
}

/**
 * 便捷构造 Anthropic provider。
 * @param options - key、base URL、API 版本与可注入的 fetch。
 * @returns 新的 provider。
 */
export function createAnthropicProvider(options: AnthropicOptions = {}): LlmProvider {
  return new AnthropicProvider(options)
}
