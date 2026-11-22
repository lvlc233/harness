/**
 * loop service（`ctx.agentLoop`）：向 `ctx.agents` 注册一个 driver 工厂，
 * 让每个 agent 按「一条输入 → 一次模型调用 → 一条回复」执行一轮，并把两端
 * 都写进绑定好的 record。
 *
 * 这一层刻意只做一条最小主路径：不执行工具、不做多步编排、不定义子 agent。
 * 要换组织方式就换一个 driver 工厂；agent / record / llm 都不需要改。
 *
 * @module @new-harness/loop
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import type {
  Agent,
  AgentDriver,
  AgentDriverHost,
  AgentOptions,
  CancelCause,
  InboxEntry,
} from '@new-harness/agent'
import type { Message, Record as RecordLog, RecordId } from '@new-harness/record'
import type { LlmMessage } from '@new-harness/llm'
import type { LoopBinding } from './types.ts'

export * from './types.ts'

/**
 * 把 record 派生出来的消息翻译成 llm 的消息形状。
 * @param message - record 派生的模型消息。
 * @returns 同角色的 llm 消息；tool 结果带上它应答的调用 id。
 */
function toLlmMessage(message: Message): LlmMessage {
  if (message.role === 'tool') {
    return { role: 'tool', content: message.content, toolCallId: message.callId }
  }
  return { role: message.role, content: message.content }
}

/**
 * 校验并读出一个 agent 的绑定。
 *
 * 负载由调用方原样给到 agent，因此这里要挡的不只是「字段错」，还有
 * 「整块不是对象」。错误消息直接写清缺什么，便于在 `agent/error` 里定位。
 * @param payload - `ctx.agents.create()` 收到的 driver 负载。
 * @returns 校验通过的绑定。
 */
function readBinding(payload: unknown): LoopBinding {
  if (payload === null || typeof payload !== 'object') {
    throw new Error('agent loop driver payload must be an object with { record, route }')
  }
  const { record, route } = payload as { record?: unknown; route?: unknown }
  if (typeof record !== 'string' || record.trim() === '') {
    throw new Error('agent loop binding.record must be a non-empty record id')
  }
  if (route === null || typeof route !== 'object') {
    throw new Error('agent loop binding.route must be an object with { provider, model }')
  }
  const { provider, model } = route as { provider?: unknown; model?: unknown }
  if (
    typeof provider !== 'string'
    || provider.trim() === ''
    || typeof model !== 'string'
    || model.trim() === ''
  ) {
    throw new Error('agent loop binding.route must contain non-empty provider and model strings')
  }
  return { record: record as RecordId, route: { provider, model } }
}

/** 单个 agent 的一轮驱动：串行地取输入、调模型、写 record。 */
class LoopDriver implements AgentDriver {
  readonly #ctx: Context
  #payload: unknown
  #closed = false
  /** 当前尚未结算的模型调用；没有调用在进行时为 undefined。 */
  #inflight: AbortController | undefined

  /**
   * @param ctx - 装配 loop 的 context，用来查找 record 与 llm。
   * @param payload - 每个 agent 各自的 driver 负载，按 `LoopBinding` 解释。
   */
  constructor(ctx: Context, payload: unknown) {
    this.#ctx = ctx
    this.#payload = payload
  }

  /**
   * 启动驱动循环；循环里的每一步失败都上报给 agent，不会让循环本身退出。
   * @param agent - 只读的 agent 视图，组装上下文时用作身份。
   * @param host - 取输入、上报失败与空闲的唯一通道。
   */
  start(agent: Agent, host: AgentDriverHost): void {
    // 循环自身意外抛出（不该发生）时也要落到 agent 的失败通道，而不是悬挂。
    void this.#run(agent, host).catch((error: unknown) => {
      host.fail(error)
      host.idle()
    })
  }

  /**
   * 中止当前进行中的模型调用；状态迁移由 agent 自己处理，这里不额外改动。
   * @param _cause - 停止原因（本驱动不需要）。
   * @param _keepInbox - 是否保留已入队输入（本驱动不需要）。
   */
  cancel(_cause: CancelCause, _keepInbox: boolean): void {
    this.#inflight?.abort()
  }

  /** 退出循环并中止进行中的请求；`take()` 的 rejection 也会让循环自然结束。 */
  dispose(): void {
    this.#closed = true
    this.#inflight?.abort()
  }

  /** 串行取输入，一轮一轮地推进，直到被销毁。 */
  async #run(agent: Agent, host: AgentDriverHost): Promise<void> {
    while (!this.#closed) {
      let entry: InboxEntry
      try {
        entry = await host.take()
      } catch {
        // 销毁时 take() 以 AGENT_DISPOSED reject，这就是循环的退出条件之一。
        return
      }
      if (this.#closed) return
      try {
        const binding = readBinding(this.#payload)
        const record = this.#resolveRecord(binding.record)
        await this.#turn(agent, host, record, binding, entry)
        host.idle()
      } catch (error) {
        // 绑定不合法、record 未注册、模型失败或 abort：上报后继续等下一轮。
        host.fail(error)
        host.idle()
      }
    }
  }

  /** 按 id 找到绑定的 record；不存在时抛错。 */
  #resolveRecord(id: RecordId): RecordLog {
    const record = this.#ctx.records.get(id)
    if (record === undefined) {
      throw new Error(`agent loop record "${id}" is not registered in ctx.records`)
    }
    return record
  }

  /**
   * 执行一轮：写用户消息，交给 context 组装这一步的材料，再调模型并把回复写回。
   * @param agent - 只读的 agent 视图，作为上下文身份。
   * @param host - 取注入内容与上报状态。
   * @param record - 绑定的 record。
   * @param binding - 模型路由绑定。
   * @param entry - 本轮的用户输入。
   */
  async #turn(
    agent: Agent,
    host: AgentDriverHost,
    record: RecordLog,
    binding: LoopBinding,
    entry: InboxEntry,
  ): Promise<void> {
    record.append('user/message', { content: entry.content })
    const messages = record.deriveMessages().map(toLlmMessage)
    const injected = host.takeInjected().map((injection) => injection.content)
    const assembly = this.#ctx.context.assemble({
      agentId: agent.id,
      recordId: record.id,
      messages,
      injected,
    })
    const requestMessages =
      assembly.system === ''
        ? assembly.messages
        : [{ role: 'system' as const, content: assembly.system }, ...assembly.messages]
    const controller = new AbortController()
    this.#inflight = controller
    try {
      const reply = await this.#ctx.llm.call(
        {
          route: binding.route,
          messages: requestMessages,
          tools: assembly.tools.length > 0 ? assembly.tools : undefined,
        },
        { signal: controller.signal },
      )
      // 本层不执行工具：reply.toolCalls 只当作「模型想调工具」的记录，不写进 record。
      // 文本为空时照样写空串，保持「一轮一条 assistant 消息」的形状。
      record.append('assistant/message', { content: reply.text })
    } finally {
      if (this.#inflight === controller) this.#inflight = undefined
    }
  }
}

/**
 * agent 驱动器装配点（`ctx.agentLoop`）：把 loop 的 driver 工厂注册到 `ctx.agents`。
 *
 * 挂载顺序有要求：先 agent、record、llm，再 loop——构造时要访问 `ctx.agents`。
 * driver 注册随本 service 的 fiber 释放，卸载 loop 之后 `create()` 会退回
 * `AGENT_NO_DRIVER`。
 */
export class AgentLoop extends Service {
  // cordis 只允许插件访问自己声明依赖的 service；声明之后挂载顺序也由它保证。
  static inject = ['agents', 'records', 'llm', 'context']

  /**
   * 在本 context 上提供 `agentLoop` service，并注册 driver 工厂。
   * @param ctx - 拥有该 service 的 context；须先挂载 agent、record 与 llm。
   */
  constructor(ctx: Context) {
    super(ctx, 'agentLoop')
    this.ctx.effect(() => {
      const unregister = this.ctx.agents.registerDriver(
        (options: AgentOptions) => new LoopDriver(this.ctx, options.driver),
      )
      return () => unregister()
    }, 'agentLoop.registerDriver()')
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `AgentLoop` service 提供的 agent 驱动器装配点。 */
    agentLoop: AgentLoop
  }
}

export default AgentLoop
