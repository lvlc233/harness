/**
 * 工具这项能力的词汇：一次调用、一份声明、一次结果。
 *
 * 这里只有类型，没有注册表；注册表和执行管线在 tools/index.ts。
 */
import type { ToolCallId } from "../ids/index.ts"

/** 一次工具调用。input 是模型给的原始参数，校验前不保证形状。 */
export interface ToolCall {
  readonly id: ToolCallId
  readonly name: string
  readonly input: unknown
  /** 参数无法解析时，调用仍然成立，错误回给模型纠正。 */
  readonly inputError?: string
  /** 协议自己的续接片段；harness 不解释。 */
  readonly native?: string
}

/**
 * 工具的输入声明。
 *
 * json 是 harness 认识的那一种；text 是只带一段文本的旧式工具，
 * 只有支持它的目标才收。
 */
export type ToolInput =
  | { readonly kind: "json"; readonly schema: Record<string, unknown> }
  | { readonly kind: "text" }

/** 一份工具声明：模型看见的名字、描述和输入形状。 */
export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly input: ToolInput
}
