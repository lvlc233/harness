/**
 * 把线协议适配成 llm seam 认识的 ChatModel。
 *
 * 这一层只做形状翻译：消息 → 请求条目、回复 → ChatReply。
 * 编报文、读流、重试都在 providers/ 自己的协议与传输里。
 */
import type { ChatModel, ChatReply, ChatRequest } from "../llm/index.ts"
import type { Message } from "../message/index.ts"
import type { Model, ModelItem, ModelReply, ModelRequest } from "./contract.ts"
import { createAnthropicModel, createOpenAIChatModel, createOpenAIModel } from "./targets.ts"

/** 把一条模型历史翻译成一次请求。system 消息并进 instructions。 */
export function toModelRequest(request: ChatRequest): ModelRequest {
  const system: string[] = request.system.trim() ? [request.system] : []
  const items: ModelItem[] = []
  for (const message of request.messages) {
    if (message.role === "system") {
      for (const part of message.parts) {
        if (part.type === "text" && part.text.trim()) system.push(part.text)
      }
      continue
    }
    for (const part of message.parts) {
      if (part.type === "text") {
        items.push({ kind: "text", from: message.role === "user" ? "outside" : "agent", text: part.text })
      } else if (part.type === "tool-call") {
        items.push({ kind: "tool-call", call: part.call })
      } else if (part.type === "tool-result") {
        items.push({
          kind: "tool-result",
          call: part.call,
          value: part.error === undefined ? part.value : { error: part.error },
        })
      }
    }
  }
  return {
    ...(system.length > 0 ? { instructions: system.join("\n\n") } : {}),
    items,
    ...(request.tools.length > 0 ? { tools: request.tools } : {}),
    ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
  }
}

export function toChatReply(reply: ModelReply): ChatReply {
  if (reply.kind === "final") return { kind: "text", text: reply.text }
  return { kind: "tool-calls", calls: reply.calls }
}

/** 一种线协议接出来的 Model，包成 llm seam 的实现。 */
export function asChatModel(model: Model): ChatModel {
  return {
    async ask(request: ChatRequest, signal?: AbortSignal): Promise<ChatReply> {
      const reply = await model.ask(toModelRequest(request), signal ?? new AbortController().signal)
      return toChatReply(reply)
    },
  }
}

export interface ChatTargetOptions {
  readonly apiKey: string
  readonly endpoint?: string
  readonly timeoutMs?: number
  readonly maxRetries?: number
}

/** OpenAI Responses 目标。 */
export function openAIResponsesTarget(options: ChatTargetOptions): (model: string) => ChatModel {
  return model => asChatModel(createOpenAIModel({ ...options, model }))
}

/** OpenAI Chat Completions 目标。 */
export function openAIChatTarget(options: ChatTargetOptions): (model: string) => ChatModel {
  return model => asChatModel(createOpenAIChatModel({ ...options, model }))
}

/** Anthropic Messages 目标。 */
export function anthropicMessagesTarget(options: ChatTargetOptions): (model: string) => ChatModel {
  return model => asChatModel(createAnthropicModel({ ...options, model }))
}

/** 从消息表里取最后一条 assistant 文本；给只看结果的调用方用。 */
export function lastAssistantText(messages: readonly Message[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role !== "assistant") continue
    const text = message.parts
      .filter(part => part.type === "text")
      .map(part => part.text)
      .join("")
    if (text.trim()) return text
  }
  return undefined
}
