/**
 * tools 层的公共词汇：工具声明、执行结果、调用结果与执行选项。
 *
 * 这里只声明形状；注册与执行在 `index.ts`。工具不认识 agent、record 或
 * loop，只接收已解析好的参数并返回文本结果。
 *
 * @module @new-harness/tools/types
 */

import type { ToolCall } from '@new-harness/llm'
import type { Agent } from '@new-harness/agent'


/** 一次工具执行返回给模型的内容。 */
export interface ToolResult {
  /** 文本结果；错误时也放在这里交给模型看。 */
  readonly content: string
  /** 是否为失败结果；失败不会让整批调用中断。 */
  readonly isError?: boolean
}

/** 执行工具时可用的上下文。 */
export interface ToolExecutionContext {
  /** 本次调用的取消信号；工具可以选择监听。 */
  readonly signal: AbortSignal
  /** 调用方 agent；subagent 等工具用它定位父。 */
  readonly agent?: Agent
}

/** 一个可被模型调用的工具声明。 */
export interface ToolDefinition {
  /** 工具名；与模型回传的 tool-call 对应，同一注册表内唯一。 */
  readonly name: string
  /** 给模型看的用途说明。 */
  readonly description: string
  /** JSON Schema 形状的参数声明。 */
  readonly parameters: Record<string, unknown>
  /**
   * 执行一次调用。
   * @param input - 已从调用参数 JSON 解析出来的值。
   * @param context - 取消信号等执行上下文。
   * @returns 交给模型的文本结果。
   */
  execute(input: unknown, context: ToolExecutionContext): Promise<ToolResult> | ToolResult
}

/**
 * 一次调用的执行前守卫。返回 `undefined` 表示放行；返回结果表示拦截，
 * 该结果直接作为调用结果（缺省 `isError: true`）。
 */
export type ToolGuard = (call: ToolCall, context: ToolExecutionContext) => ToolResult | undefined

/** 一次调用的执行结果，保留调用身份以便写回 record。 */
export interface ToolCallResult {
  /** 模型给出的调用 id。 */
  readonly callId: string
  /** 工具名。 */
  readonly name: string
  /** 交给模型的内容。 */
  readonly content: string
  /** 是否失败。 */
  readonly isError: boolean
}

/** 声明一个工具时的选项。 */
export interface DeclareOptions {
  /** 作用域 key；省略表示全局。 */
  readonly scope?: string
  /**
   * 是否默认不进 `schemas()`；默认 false。
   *
   * 标记为 deferred 的工具仍可执行，但不会出现在模型看到的 schema 表面，
   * 直到调用 `activate(name)`。标记按工具名记在注册表上，与 scope 无关。
   */
  readonly deferred?: boolean
}

/** 某个 scope 对全局工具的可见性限制。 */
export interface ToolRestriction {
  /** 只保留这些名字。 */
  readonly allow?: readonly string[]
  /** 去掉这些名字。 */
  readonly deny?: readonly string[]
}

/** 一次批量执行的选项。 */
export interface ExecuteOptions {
  /** 取消信号；abort 后未开始的调用不再执行。 */
  readonly signal?: AbortSignal
  /** 并发上限；默认 10。 */
  readonly maxParallelToolCalls?: number
  /** 解析工具时使用的单个 scope key；省略只看全局。 */
  readonly scope?: string
  /** 解析工具时使用的 scope 链，从远到近；优先于 scope。 */
  readonly scopes?: readonly string[]
  /** 调用方 agent；传给工具执行上下文。 */
  readonly agent?: Agent
}

/** 一次批量执行的结果。 */
export interface ToolExecution {
  /** 与输入 calls 一一对应、顺序一致的结果。 */
  readonly results: readonly ToolCallResult[]
}
