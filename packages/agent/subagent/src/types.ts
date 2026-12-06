/**
 * subagent 层的词汇：activation、结果、provider 请求，以及错误码。
 *
 * 这里只有形状；树、终止顺序与事件在 `index.ts`。subagent 关系不是一条
 * 记录，而是一次执行：provider 准备子 agent，父子边由 agent 注册表在创建时
 * 连上、由子 agent 的域销毁时摘除，本层持有投递与释放。
 *
 * @module @new-harness/subagent/types
 */

import type { Branded } from '@new-harness/brand'
import type { Agent, AgentHandle, AgentId } from '@new-harness/agent'

/** 一次子 agent 执行的身份。 */
export type ActivationId = Branded<'ActivationId'>

/** 子 agent 执行结束后的结果。 */
export interface SubagentResult {
  /** 子 agent 身份。 */
  readonly childId: AgentId
  /** 子 agent 的持久化会话 id；未持久化时省略。 */
  readonly sessionId?: string
  /** 子 agent 最后一轮的文本结果。 */
  readonly content: string
}

/** provider 启动一次子执行时拿到的请求。 */
export interface SubagentProviderRequest {
  /** 发起委派的父 agent。 */
  readonly parent: Agent
  /** 初始任务文本。 */
  readonly prompt: string
  /** 可选的显示标签。 */
  readonly label?: string
  /** 这个子 agent 在树中的深度；根为 0。 */
  readonly depth: number
  /** 子 agent 的模型覆盖。 */
  readonly route?: { readonly provider?: string; readonly model?: string }
  /**
   * 子 agent 的 Agent 模式 id；省略时用 provider 的 `defaultMode`。
   *
   * 模式是能力组织契约，provider 按 home 解析它（`<home>/modes/<id>.md` 覆盖
   * 内置）；这里只传 id，不传模式对象。
   */
  readonly mode?: string
  /** 父会话 id；用于子会话元数据。 */
  readonly parentSessionId?: string
}

/** provider 准备好子执行之后交回本层的东西。 */
export interface SubagentProviderRun {
  /** 已创建的本地子 agent。 */
  readonly child: AgentHandle
  /** 本次执行的结果；由 provider 决定何时 settle。 */
  readonly result: Promise<SubagentResult>
  /** 追加一轮并返回结果；多轮子 agent 使用。 */
  readonly send?: (content: string) => Promise<SubagentResult>
}

/** 子 agent 后端；创建子 agent 与解释结果都由它负责。 */
export interface SubagentProvider {
  /** provider 名；同一注册表内唯一。 */
  readonly name: string
  /**
   * 准备一次子执行。
   * @param request - 父 agent、任务、深度。
   * @returns 子 agent 句柄与结果 Promise。
   */
  start(request: SubagentProviderRequest): Promise<SubagentProviderRun>
}

/** 交给调用方的一次 activation 句柄。 */
export interface SubagentActivation {
  /** 本次执行身份。 */
  readonly id: ActivationId
  /** 父 agent 身份。 */
  readonly parentId: AgentId
  /** 子 agent 身份。 */
  readonly childId: AgentId
  /** 显示名；缺省用标签，再缺省用子 agent id。 */
  readonly name: string
  /** 树深度；父为 0 时子为 1。 */
  readonly depth: number
  /** 本次执行的结果。 */
  readonly result: Promise<SubagentResult>
  /** 给这个子 agent 追加一条输入。 */
  send(content: string): void
  /**
   * 追加输入并等待这一轮结果。
   * @param content - 新输入。
   * @returns 子 agent 结果。
   */
  sendAndWait(content: string): Promise<SubagentResult>
  /** 取消这个子 agent 当前工作；原因记为 parent。 */
  interrupt(): void
  /** 只关掉这一次 activation；幂等。 */
  dispose(): Promise<void>
}

/** `startActivation()` 的选项。 */
export interface StartActivationOptions {
  /** 父 agent；其身份决定树位置。 */
  readonly parent: Agent
  /** 初始任务文本。 */
  readonly prompt: string
  /** 可选的显示标签。 */
  readonly label?: string
  /** 相对根的最大深度；缺省不限。 */
  readonly maxDepth?: number
  /** 指定 provider；缺省用第一个注册的。 */
  readonly provider?: string
  /** 子 agent 的模型覆盖。 */
  readonly route?: { readonly provider?: string; readonly model?: string }
  /** 子 agent 的 Agent 模式 id；省略时用 provider 的 `defaultMode`。 */
  readonly mode?: string
  /** 父会话 id；用于子会话元数据。 */
  readonly parentSessionId?: string
}

/** {@link SubagentError} 携带的稳定错误码。 */
export type SubagentErrorCode =
  | 'SUBAGENT_INVALID'
  | 'SUBAGENT_NO_PROVIDER'
  | 'SUBAGENT_DEPTH_EXCEEDED'
  | 'SUBAGENT_DUPLICATE_CHILD'
  | 'SUBAGENT_DISPOSED'

/** subagent 层抛出的错误都带有稳定的 {@link SubagentErrorCode}。 */
export class SubagentError extends Error {
  /** 引发该错误的机器可读原因。 */
  readonly code: SubagentErrorCode

  /**
   * @param code - 引发该错误的机器可读原因。
   * @param message - 人类可读的说明。
   */
  constructor(code: SubagentErrorCode, message: string) {
    super(message)
    this.name = 'SubagentError'
    this.code = code
  }
}
