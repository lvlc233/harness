/**
 * agent 运行时与其 driver 之间的 seam，以及发布给监听者的生命周期 event。
 *
 * agent 状态机本身在 `internal.ts`；挂载本包的 service 在 `index.ts`。
 * 本模块声明两侧共同编码所依据的契约，不拥有任何行为。
 *
 * @module @new-harness/agent/runtime-types
 */

import type { Agent, AgentHandle, AgentPhase, CancelCause, InboxEntry, Injection } from './types.ts'

/**
 * 交给 driver 的运行时面。这是 driver 观察与改写 agent 状态的唯一入口。
 */
export interface AgentDriverHost {
  /** 当前 agent 的命令面；driver 需要给工具传调用方时使用。 */
  readonly handle: AgentHandle
  /**
   * 发布一次状态迁移。
   * @param next - 要进入的状态。
   */
  setPhase(next: AgentPhase): void
  /** driver 完成了一轮；队列中不再有输入时进入 idle。 */
  idle(): void
  /**
   * 使当前活动失败，发布 `agent/error`，并 reject 挂起的
   * {@link AgentHandle.whenIdle}；状态回到 idle。
   * @param error - 暴露给等待者的失败。
   */
  fail(error: unknown): void
  /**
   * 按全局入队顺序取下一个投递条目；为空时挂起。
   * @returns 下一个条目；销毁后为 rejection。
   */
  take(): Promise<InboxEntry>
  /**
   * 排空注入队列，不触碰投递队列。
   * @returns 自上次排空以来入队的全部注入条目，最旧的在前。
   */
  takeInjected(): Injection[]
  /** 最近一次 cancel 的原因，直到下一次入队将其清除。 */
  readonly cause: CancelCause | undefined
  /** agent 是否已被销毁。 */
  readonly disposed: boolean
}

/** 绑定到单个 agent 的 driver；service 每次 `create()` 创建一个。 */
export interface AgentDriver {
  /**
   * 把 driver 绑定到刚发布的 agent，并开始驱动它。
   * @param agent - 只读的 agent 视图。
   * @param host - 观察与改写 agent 状态的唯一通道。
   */
  start(agent: Agent, host: AgentDriverHost): void | Promise<void>
  /**
   * 停止当前活动，并丢弃或保留已入队的输入。
   * @param cause - 停止原因，也经由 {@link AgentDriverHost.cause} 暴露。
   * @param keepInbox - 已入队的投递条目是否在停止后保留。
   */
  cancel?(cause: CancelCause, keepInbox: boolean): void | Promise<void>
  /** 释放 driver 资源；在 agent 销毁时调用一次。 */
  dispose?(): void | Promise<void>
}

declare module 'cordis' {
  interface Events {
    /**
     * 一个 agent 已发布，其 driver 即将启动。
     * @param agent - 刚发布的 agent。
     * @mode emit
     */
    'agent/created'(agent: Agent): void
    /**
     * agent 的生命周期阶段改变了。
     * @param agent - 状态改变的那个 agent。
     * @param previous - 离开的状态。
     * @param next - 刚进入的状态。
     * @mode emit
     */
    'agent/phase'(agent: Agent, previous: AgentPhase, next: AgentPhase): void
    /**
     * 一个条目被收进某个 agent 的投递队列。
     * @param agent - inbox 增长的那个 agent。
     * @param entry - 入队的条目。
     * @mode emit
     */
    'agent/inbox'(agent: Agent, entry: InboxEntry): void
    /**
     * agent 的一次活动失败。失败不改变可观察阶段，调用方之后仍是 idle。
     * @param agent - 失败的那个 agent。
     * @param error - 失败原因，原样转发。
     * @mode emit
     */
    'agent/error'(agent: Agent, error: unknown): void
    /**
     * 一个 agent 在其 driver 与 fiber 拆除后离开注册表。
     * @param agent - 那个被销毁的 agent。
     * @mode emit
     */
    'agent/disposed'(agent: Agent): void
  }
}
