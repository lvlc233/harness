/**
 * 模型接入：一次请求、一次回复。
 *
 * 这里只定 seam：请求长什么样、回复长什么样、provider 从哪里来。
 * 具体某家的编报文在 providers/ 里，接进来时注册成 provider。
 */
import type { Component, Context } from "cordis"
import type { Message } from "../message/index.ts"
import type { ToolCall, ToolDefinition } from "../tools/contract.ts"

export interface ChatRequest {
  readonly system: string
  readonly messages: readonly Message[]
  readonly tools: readonly ToolDefinition[]
  readonly maxOutputTokens?: number
}

export type ChatReply =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "tool-calls"; readonly calls: readonly ToolCall[] }

export interface ChatModel {
  ask(request: ChatRequest, signal?: AbortSignal): Promise<ChatReply>
}

export type ModelFactory = (model: string) => ChatModel

export class LlmRegistry {
  private readonly providers = new Map<string, ModelFactory>()

  register(provider: string, factory: ModelFactory): () => boolean {
    if (this.providers.has(provider)) throw new Error(`provider 已注册：${provider}`)
    this.providers.set(provider, factory)
    return () => this.providers.delete(provider)
  }

  resolve(provider: string, model: string): ChatModel {
    const factory = this.providers.get(provider)
    if (!factory) throw new Error(`没有这个 provider：${provider}`)
    return factory(model)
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
