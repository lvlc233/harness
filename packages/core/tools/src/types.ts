/**
 * tools 层的公共词汇：工具声明、执行结果、调用结果与执行选项。
 *
 * 这里只声明形状；注册与执行在 `index.ts`。工具不认识 agent、record 或
 * loop，只接收已解析好的参数并返回文本结果。
 *
 * 作用域在这里只作为形状出现：`Scope` 的身份与生命周期由 `@new-harness/scope`
 * 定义，本模块不复制它的规则。
 *
 * @module @new-harness/tools/types
 */

import type { ToolCall } from '@new-harness/llm'
import type { Agent } from '@new-harness/agent'
import type { ImageAttachmentRef } from '@new-harness/attachment'
import type { Scope } from '@new-harness/scope'

/**
 * 工具结果里的一块内容：一段文本，或一张**已经存在**的图片引用。
 *
 * 图片必须由工具先经 `ctx.attachments` 存好再返回引用；工具结果的 blocks 不进
 * 请求的内联字节，`@new-harness/loop` 把它原样写进 `tool/result`，适配器在
 * wire 上把它映射成确定性文本占位。内联 base64 不是合法形状。
 */
export type ToolResultBlock =
  | {
    /** 块类型判别字段。 */
    readonly type: 'text'
    /** 文本正文。 */
    readonly text: string
  }
  | {
    /** 块类型判别字段。 */
    readonly type: 'image'
    /** 不可变图片字节的引用。 */
    readonly attachment: ImageAttachmentRef
  }

/** 一次工具执行返回给模型的内容。 */
export interface ToolResult {
  /** 文本结果；错误时也放在这里交给模型看。 */
  readonly content: string
  /** 是否为失败结果；失败不会让整批调用中断。 */
  readonly isError?: boolean
  /**
   * 可选的内容块；工具返回图片时给出。
   *
   * 只接受 {@link ToolResultBlock} 的形状：文本块，或带完整附件引用的图片块。
   * 纯文本结果保持只给 `content`，形状与以前一致。
   */
  readonly blocks?: readonly ToolResultBlock[]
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
  /** 工具名；与模型回传的 tool-call 对应，同一层内唯一。 */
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
  /** 工具给出的内容块；纯文本结果没有这个字段。 */
  readonly blocks?: readonly ToolResultBlock[]
}

/** 声明一个工具时的选项。 */
export interface DeclareOptions {
  /**
   * 声明落到哪个域层；省略时用调用方所在的域（`scopeOf(this.ctx)`），
   * 调用方不在任何域里就落进全局层。
   */
  readonly scope?: Scope
  /**
   * 是否默认不进 `schemas()`；默认 false。
   *
   * 标记为 deferred 的工具仍可执行，但不会出现在模型看到的 schema 表面，
   * 直到调用 `activate(name)`。标记按工具名记在注册表上，与域无关。
   */
  readonly deferred?: boolean
}

/** 某个域对工具的可见性限制。 */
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
  /**
   * 解析工具时使用的域；省略时用调用方所在的域（`scopeOf(this.ctx)`），
   * 调用方不在任何域里就只查全局层。
   */
  readonly scope?: Scope
  /** 调用方 agent；传给工具执行上下文。 */
  readonly agent?: Agent
  /**
   * 调用真正开始前的回调：参数 JSON 已解析、域校验与 guards 都已通过，
   * `tool.execute()` 之前 await 它。
   *
   * 未知工具、坏参数、被 guard 拦下的调用不会触发它——这些调用本来就不执行。
   * 回调抛错时该批执行直接失败，不再执行这个调用。
   */
  readonly onStart?: (call: ToolCall) => Promise<void> | void
}

/** 一次批量执行的结果。 */
export interface ToolExecution {
  /** 与输入 calls 一一对应、顺序一致的结果。 */
  readonly results: readonly ToolCallResult[]
}
