/**
 * agent 层的领域词汇：消费者持有的只读视图、用来驱动它的命令，
 * 以及可供分支处理的错误。
 *
 * 运行时状态、driver seam 与生命周期 event 属于 `runtime-types.ts`；
 * 本模块只声明形状，不拥有任何行为。
 *
 * @module harness/agent/types
 */

import type { Context } from 'cordis'

/** 单个 agent 的生命周期状态。 */
export type AgentStatus = 'idle' | 'running' | 'cancelling' | 'failed'

/** 一个 inbox 条目属于哪个待处理队列。 */
export type InboxKind = 'followup' | 'steer' | 'inject'

/** 收进 agent inbox 的一个输入单元。 */
export interface InboxEntry {
  /** 该条目所在的队列。 */
  readonly kind: InboxKind
  /** 调用方提供的文本；agent 层从不解释它。 */
  readonly content: string
  /** 可选的来源标签，原样转发给 driver。 */
  readonly source?: string
  /** 条目入队时记录的 epoch 毫秒时间戳。 */
  readonly at: number
}

/** {@link AgentHandle.followup}、`steer` 与 `inject` 接受的调用方输入。 */
export interface AgentInput {
  /** 原样入队的文本。 */
  content: string
  /** 可选的来源标签，原样转发给 driver。 */
  source?: string
}

/** {@link AgentRegistry.create} 的选项。 */
export interface AgentOptions {
  /**
   * 调用方指定的 agent 身份；省略时由注册表生成 `agent-<n>`。
   * 记录（record）不在 agent 里，绑定由 loop 负责。
   */
  id?: string
  /** 父 agent 的 id；根 agent 为 undefined。 */
  parent?: string
  /**
   * 在 agent 发布之前，针对该 agent 自己的 fiber context 运行。
   * 抛出异常或返回 rejection 都会回滚这次创建。
   */
  setup?: (agentCtx: Context, agent: Agent) => void | Promise<void>
  /** 转发给已注册 driver 工厂的不透明负载。 */
  driver?: unknown
}

/**
 * 单个 agent 的只读观察面。
 *
 * `status` 只能经由 agent 自身（driver host 或 handle）改变；
 * 消费者只观察它，从不改写它。
 */
export interface Agent {
  /** agent 身份，在单个 service 实例内唯一。 */
  readonly id: string
  /** 父 agent 的 id；根 agent 为 undefined。 */
  readonly parent: string | undefined
  /** 每个 agent 各自的 Cordis context：即该 agent 自己 fiber 的 `fiber.ctx`。 */
  readonly ctx: Context
  /** 当前生命周期状态；与最近一次 `agent/status` 迁移保持一致。 */
  readonly status: AgentStatus
}

/**
 * 交给创建 agent 的调用方的命令面。
 *
 * 除 {@link whenIdle} 与 {@link dispose} 外，每个方法都是发后即忘；
 * 入队的输入会按各方法的约定唤醒 driver。
 */
export interface AgentHandle {
  /** 该 handle 所命令的 agent。 */
  readonly agent: Agent
  /**
   * 放入下一轮队列（next-turn）并唤醒 driver（idle -> running）。
   * @param input - 待入队的内容与可选来源标签。
   */
  followup(input: AgentInput): void
  /**
   * 放入下一步队列（next-step）并唤醒 driver（idle -> running）。
   * @param input - 待入队的内容与可选来源标签。
   */
  steer(input: AgentInput): void
  /**
   * 只放入注入队列：不唤醒，也不改变状态。
   * @param input - 待入队的内容与可选来源标签。
   */
  inject(input: AgentInput): void
  /**
   * 中止当前轮次，并清空两个待处理队列；`keepInbox` 为真时保留它们。
   * @param cause - 调用方给出的原因，经由 {@link AgentDriverHost.cause}
   *   暴露给 driver。
   * @param options - 取消选项；`keepInbox` 保留已入队的输入。
   */
  cancel(cause?: unknown, options?: { keepInbox?: boolean }): void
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
