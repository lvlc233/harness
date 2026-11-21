/**
 * 模型接入：一次请求、一次回复。
 *
 * 这里只定 seam：请求长什么样、回复长什么样、流式与用量怎么报、provider
 * 从哪里来。具体某家的编报文、传输、重试在 providers/ 里（旧实现迁移过来）。
 */
import type { Component, Context } from "cordis"
import type { Message } from "../message/index.ts"
import type { ToolCall, ToolDefinition } from "../tools/contract.ts"

export interface ChatRequest {
  readonly system: string
  readonly messages: readonly Message[]
  readonly tools: readonly ToolDefinition[]
  readonly maxOutputTokens?: number
  readonly reasoningEffort?: string
}

/** 一次模型的用量。字段与 providers 的 ModelUsage 对齐。 */
export interface Usage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly reasoningTokens?: number
}

/** 流式观察端：只用于展示，不参与工具执行。 */
export interface StreamObserver {
  onText?(delta: string): void
  onReasoning?(delta: string): void
}

export type ChatReply =
  | { readonly kind: "text"; readonly text: string; readonly usage?: Usage }
  | { readonly kind: "tool-calls"; readonly calls: readonly ToolCall[]; readonly usage?: Usage }

export interface ChatModel {
  ask(request: ChatRequest, signal?: AbortSignal, observer?: StreamObserver): Promise<ChatReply>
}

export type ModelFactory = (model: string) => ChatModel

/** provider 自己声明的能力上限；调用方据此裁剪参数。 */
export interface ModelInfo {
  readonly maxOutputTokens?: number
  readonly contextWindow?: number
}

export class LlmRegistry {
  private readonly providers = new Map<string, { factory: ModelFactory; info: ModelInfo }>()

  register(provider: string, factory: ModelFactory, info: ModelInfo = {}): () => boolean {
    if (this.providers.has(provider)) throw new Error(`provider 已注册：${provider}`)
    this.providers.set(provider, { factory, info })
    return () => this.providers.delete(provider)
  }

  resolve(provider: string, model: string): ChatModel {
    const entry = this.providers.get(provider)
    if (!entry) throw new Error(`没有这个 provider：${provider}`)
    return entry.factory(model)
  }

  /** 没有声明就返回 undefined；调用方按"不限制"处理。 */
  describe(provider: string): ModelInfo | undefined {
    return this.providers.get(provider)?.info
  }
}

declare module "cordis" {
  interface Context {
    llm?: LlmRegistry
  }
}

export function llmPlugin(): Component {
  return {
    name: "llm",
    apply(ctx: Context) {
      ctx.reflect.provide("llm", new LlmRegistry())
    },
  }
}
