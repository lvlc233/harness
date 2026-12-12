/**
 * agent 层的领域词汇：身份、可观察状态、投递目标、注入、取消原因，以及错误。
 *
 * 运行时状态、driver seam 与生命周期 event 属于 `runtime-types.ts`；
 * 本模块只声明形状，不拥有任何行为。
 *
 * @module @new-harness/agent/types
 */

import type { Branded } from '@new-harness/brand'
import type { Context } from 'cordis'
import type { SubprocessService } from '@new-harness/subprocess'
import type { Scope } from '@new-harness/scope'

/** agent 身份；与 record id、call id 等字符串在类型上不可互换。 */
export type AgentId = Branded<'AgentId'>

/**
 * 可观察的生命周期阶段表。不同组织方式可以按需合并扩展自己的阶段。
 *
 * 内置三项只回答三个问题：能不能继续提交（idle）、是否在跑（running）、
 * 是否在收尾（stopping）。失败不是阶段：它通过 `agent/error` 事件表达，
 * 之后阶段回到 idle，agent 要么继续接收输入，要么由调用方销毁。
 * [new review]
 */
export interface AgentPhaseMap {
  /** 空闲：没有在推进，可以继续提交。 */
  idle: true
  /** 运行中：driver 正在消费投递或推进自己的工作。 */
  running: true
  /** 收尾中：已请求停止，尚未落定。 */
  stopping: true
}

/** 当前生命周期阶段；由 {@link AgentPhaseMap} 声明的键决定取值集合。 */
export type AgentPhase = keyof AgentPhaseMap

/** 用户消息里的一张图片引用；与 attachment seam 的 `ImageAttachmentRef` 同形。 */
export interface InboxImageRef {
  /** 稳定标识；当前实现里等于 `sha256`。 */
  readonly id: string
  /** 图片 MIME 类型；只允许 attachment seam 认识的四种。 */
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  /** 解码后的字节数。 */
  readonly size: number
  /** 字节的 sha256 十六进制摘要。 */
  readonly sha256: string
  /** 可选的展示名。 */
  readonly name?: string
}

/**
 * 用户消息里的一份文件引用；与 attachment seam 的 `FileAttachmentRef` 同形。
 *
 * agent 层只透传它，不解析字节；driver 把引用写进 record，由请求组装层换成
 * 文本占位。
 */
export interface InboxFileRef {
  /** 稳定标识。 */
  readonly id: string
  /** 文件 MIME 类型，形如 `type/subtype`。 */
  readonly mediaType: string
  /** 解码后的字节数。 */
  readonly size: number
  /** 字节的 sha256 十六进制摘要。 */
  readonly sha256: string
  /** 展示名。 */
  readonly name: string
  /** 字节的绝对位置；模型按它调文件工具读取内容。 */
  readonly path: string
}

/**
 * 一条用户消息的内容块；agent 层只透传，不解释。
 *
 * 文本、图片与文件块按原顺序交给 driver；图片与文件块只带引用，字节在附件
 * 服务里。
 */
export type InboxBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: InboxImageRef }
  | { readonly type: 'file'; readonly attachment: InboxFileRef }

/**
 * 一条已经进入 agent 投递队列的用户消息。
 *
 * 队列本身不带推进语义：什么时候取、取几条、算一轮还是一步，
 * 由 driver 按自己的组织方式决定。
 */
export interface InboxEntry {
  /** 调用方提供的文本；agent 层从不解释它。 */
  readonly content: string
  /** 可选的完整内容块；带图片时 driver 用它写入 record。 */
  readonly blocks?: readonly InboxBlock[]
  /** 可选的来源标签，原样转发给 driver。 */
  readonly source?: string
  /** 不透明元数据，agent 原样交给 driver，不解释。 */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** 条目入队时记录的 epoch 毫秒时间戳。 */
  readonly at: number
}

/**
 * 一条模型可见的注入上下文。
 *
 * 注入不进入用户消息历史，也不唤醒 driver；它在 driver 的下一个 step
 * 开始时由 {@link AgentDriverHost.takeInjected} 取走。
 */
export interface Injection {
  /** 注入的文本。 */
  readonly content: string
  /** 可选的来源标签，原样转发给 driver。 */
  readonly source?: string
  /** 入队时记录的 epoch 毫秒时间戳。 */
  readonly at: number
}

/** {@link AgentHandle.send} 与 {@link AgentHandle.inject} 接受的调用方输入。 */
export interface AgentInput {
  /** 原样入队的文本。 */
  content: string
  /**
   * 可选的完整内容块（文本 + 图片引用），原样入队并交给 driver。
   *
   * 没有图片时调用方不必设置；driver 只把它写进 record，不在这里解析字节。
   */
  blocks?: readonly InboxBlock[]
  /** 可选的来源标签，原样转发给 driver。 */
  source?: string
  /**
   * 不透明元数据：agent 不改写、不解释，原样交给 driver。
   * 例如 driver 可以约定 `metadata.target` 表示自己的推进位置。
   */
  metadata?: Readonly<Record<string, unknown>>
}

/** {@link AgentHandle.send} 的选项。 */
export interface SendOptions {
  /** 是否叫醒 driver；默认 true。 */
  wake?: boolean
}

/**
 * 取消原因。
 *
 * 记录、遥测和 driver 都需要知道"是谁按了停止"，所以原因类型化，
 * 而不是 `unknown`。
 */
export type CancelCause =
  | { readonly kind: 'user' }
  | { readonly kind: 'parent' }
  | { readonly kind: 'hook'; readonly reason: string }
  | { readonly kind: 'disposed' }

/** {@link AgentRegistry.create} 的选项。 */
export interface AgentOptions {
  /**
   * 调用方指定的 agent 身份；省略时由注册表生成 `agent-<n>`。
   * 记录（record）不在 agent 里，绑定由 loop 负责。
   */
  readonly id?: AgentId
  /**
   * 在 agent 发布之前，针对该 agent 自己的 fiber context 运行。
   * 抛出异常或返回 rejection 都会回滚这次创建。
   */
  setup?: (agentCtx: Context, agent: Agent) => void | Promise<void>
  /**
   * 父 agent：新 agent 的域嵌在 `parent.scope.ctx` 下，发布后在同一对身份
   * 之间连一条归属边。给了它时以父 agent 的域为挂载点。
   */
  readonly parent?: Agent
  /**
   * 只挂域、不连归属边：新 agent 的域嵌在这个域下。harness 的根域用它。
   * 与 `parent` 同时给时以 `parent` 的域为挂载点。
   */
  readonly domain?: Scope
  /** 转发给已注册 driver 工厂的不透明负载；agent 不解释其形状。 */
  driver?: unknown
}

/** 一次 per-agent 审批请求。 */
export interface AgentApprovalRequest {
  /** 请求类型。 */
  readonly kind: 'command'
  /** 命令原文。 */
  readonly command: string
  /** 执行目录。 */
  readonly cwd: string
  /** 发起工具。 */
  readonly tool?: string
}

/** per-agent 审批接口。 */
export interface AgentApproval {
  /**
   * 决定是否允许。
   * @param request - 审批请求。
   * @returns 是否放行。
   */
  decide(request: AgentApprovalRequest): boolean | Promise<boolean>
}

/** 一次 per-agent sandbox 准备请求。 */
export interface AgentSandboxRequest {
  /** 命令原文。 */
  readonly command: string
  /** 执行目录。 */
  readonly cwd: string
}

/** per-agent sandbox 放行结果。 */
export interface AgentSandboxPrepared {
  /** 最终命令。 */
  readonly command: string
  /** 最终目录。 */
  readonly cwd: string
}

/** per-agent sandbox 接口。 */
export interface AgentSandbox {
  /**
   * 准备一条命令。
   * @param request - 命令与目录。
   * @returns 放行结果。
   */
  prepare(request: AgentSandboxRequest): Promise<AgentSandboxPrepared>
}

/**
 * 单个 agent 的只读观察面。
 *
 * `phase` 只能经由 agent 自身（driver host 或 handle）改变；
 * 消费者只观察它，从不改写它。
 */
export interface Agent {
  /** agent 身份，在单个 service 实例内唯一。 */
  readonly id: AgentId
  /** 该 agent 自己的域：生命周期就是这个域的 fiber 的生命周期。 */
  readonly scope: Scope
  /** 该 agent 自己的 Cordis context，等于 `scope.ctx`：即该 agent 自己 fiber 的 `fiber.ctx`。 */
  readonly ctx: Context
  /** 当前生命周期阶段；与最近一次 `agent/phase` 迁移保持一致。 */
  readonly phase: AgentPhase
  /** 宿主提供的会话 id；未绑定时省略。 */
  readonly sessionId?: string
  /** 可选的 per-agent 审批；省略时用全局 approval。 */
  readonly scopedApproval?: AgentApproval
  /** 可选的 per-agent sandbox；省略时用全局 sandbox。 */
  readonly scopedSandbox?: AgentSandbox
  /** 可选的 per-agent subprocess；省略时用全局 subprocess。 */
  readonly scopedSubprocess?: Pick<SubprocessService, 'spawn'>
}

/**
 * 交给创建 agent 的调用方的命令面。
 *
 * 除 {@link whenIdle} 与 {@link dispose} 外，每个方法都是发后即忘；
 * 入队的输入进入单条 FIFO，是否唤醒由 {@link SendOptions.wake} 决定。
 * 推进边界（一轮、一步、一个节点）由 driver 解释，agent 不定义。
 */
export interface AgentHandle {
  /** 该 handle 所命令的 agent。 */
  readonly agent: Agent
  /**
   * 投递一条用户消息，进入单条 FIFO。
   * @param input - 待入队的内容、可选来源标签与不透明元数据。
   * @param options - `wake` 为 false 时只排队、不叫醒 driver（默认叫醒）。
   */
  send(input: AgentInput, options?: SendOptions): void
  /**
   * 注入模型可见上下文：不唤醒，也不进入用户消息历史。
   * @param input - 待注入的内容与可选来源标签。
   */
  inject(input: AgentInput): void
  /**
   * 请求停止：进入 stopping，交给 driver 收尾，再回到 idle。
   * 默认中止当前工作并清空待处理队列；`keepInbox` 为真时保留队列。
   * @param cause - 停止原因；省略时记为 `{ kind: 'user' }`。
   * @param options - 取消选项；`keepInbox` 保留已入队的输入。
   */
  cancel(cause?: CancelCause, options?: { keepInbox?: boolean }): void
  /**
   * 当 agent 在队列中没有待处理输入、进入 idle 时 resolve。
   * @returns 进入 idle 时 fulfilled，失败时 rejected，销毁后立即 fulfilled。
   */
  whenIdle(): Promise<void>
  /**
   * 销毁 agent、其 driver 与其 fiber context。幂等。
   * @returns 在 driver 与 fiber 拆除完成后 fulfilled。
   */
  dispose(): Promise<void>
}

/** {@link AgentError} 携带的稳定错误码。 */
export type AgentErrorCode = 'AGENT_NO_DRIVER' | 'AGENT_DUPLICATE' | 'AGENT_DISPOSED'

/** agent 层抛出的错误都带有稳定的 {@link AgentErrorCode}。 */
export class AgentError extends Error {
  /** 引发该错误的机器可读原因。 */
  readonly code: AgentErrorCode

  /**
   * @param code - 引发该错误的机器可读原因。
   * @param message - 人类可读的说明。
   */
  constructor(code: AgentErrorCode, message: string) {
    super(message)
    this.name = 'AgentError'
    this.code = code
  }
}
