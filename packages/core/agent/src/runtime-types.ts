/**
 * agent 运行时与其 driver 之间的 seam，以及发布给监听者的生命周期 event。
 *
 * agent 状态机本身在 `internal.ts`；挂载本包的 service 在 `index.ts`。
 * 本模块声明两侧共同编码所依据的契约，不拥有任何行为。
 *
 * @module harness/agent/runtime-types
 */

import type { Agent, AgentStatus, InboxEntry } from './types.ts'

/**
 * 交给 driver 的运行时面。这是 driver 观察与改写 agent 状态的唯一入口。
 */
export interface AgentDriverHost {
  /**
   * 发布一次状态迁移。
   * @param next - 要进入的状态。
   */
  setStatus(next: AgentStatus): void
  /** driver 完成了一轮；队列中不再有输入时进入 idle。 */
  idle(): void
  /**
   * 使当前活动失败，并 reject 所有挂起的 {@link AgentHandle.whenIdle}。
   * @param error - 暴露给等待者与 `agent/status` 的失败。
   */
  fail(error: unknown): void
  /**
   * 按全局入队顺序取下一个 followup/steer 条目；为空时挂起。
   * @returns 下一个条目；销毁后为 rejection。
   */
  take(): Promise<InboxEntry>
  /**
   * 排空注入队列，不触碰 followup/steer。
   * @returns 自上次排空以来入队的全部条目，最旧的在前。
   */
  takeInjected(): InboxEntry[]
  /** 最近一次 cancel 的原因，直到下次入队将其清除。 */
  readonly cause: unknown | undefined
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
   * 停止当前轮次，并丢弃或保留已入队的输入。
   * @param cause - 调用方给出的取消原因，也经由
   *   {@link AgentDriverHost.cause} 暴露。
   * @param keepInbox - 已入队的 followup/steer 输入是否在取消后保留。
   */
  cancel?(cause: unknown, keepInbox: boolean): void | Promise<void>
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
     * agent 的生命周期状态改变了。
     * @param agent - 状态改变的那个 agent。
     * @param previous - 离开的状态。
     * @param next - 刚进入的状态。
     * @mode emit
     */
    'agent/status'(agent: Agent, previous: AgentStatus, next: AgentStatus): void
    /**
     * 一个条目被收进某个 agent 的 inbox。followup、steer 与 inject 都会发出该
     * 事件，且发生在任何 driver 取走该条目之前。
     * @param agent - inbox 增长的那个 agent。
     * @param entry - 入队的条目。
     * @mode emit
     */
    'agent/inbox'(agent: Agent, entry: InboxEntry): void
    /**
     * 一个 agent 在其 driver 与 fiber 拆除后离开注册表。
     * @param agent - 那个被销毁的 agent。
     * @mode emit
     */
    'agent/disposed'(agent: Agent): void
  }
}
