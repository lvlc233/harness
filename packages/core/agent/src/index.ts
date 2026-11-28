/**
 * Agent service：注册 `agents` service（`ctx.agents`），拥有活跃注册表，
 * 并把创建交由最近注册的 driver 工厂处理。
 *
 * 运行时状态机在 `internal.ts`；公共契约由 `types.ts` 与 `runtime-types.ts`
 * 再导出。
 *
 * @module @new-harness/agent
 */

import { brandString } from '@new-harness/brand'
import { createScope } from '@new-harness/scope'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import { AgentError } from './types.ts'
import type { Agent, AgentHandle, AgentId, AgentOptions } from './types.ts'
import type { AgentDriver } from './runtime-types.ts'
import { AgentRuntime } from './internal.ts'

export * from './types.ts'
export * from './runtime-types.ts'

/**
 * 挂载为 `ctx.agents` 的 agent 注册表。它拥有活跃的 runtime、driver 工厂栈，
 * 以及创建事务（fiber、setup、发布、回滚）。
 *
 * driver 由外部注册；没有 driver 时，`create()` 以 `AGENT_NO_DRIVER` reject。
 */
export class AgentRegistry extends Service {
  private agents = new Map<AgentId, AgentRuntime>()
  private drivers: Array<(options: AgentOptions) => AgentDriver> = []
  private counter = 0

  /**
   * 在本 context 上提供 `agents` service。
   * @param ctx - 拥有该 service 及其 driver 工厂的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'agents')
  }

  /**
   * 在插件 fiber 上注册一个 driver 工厂。
   * @param factory - 为一次创建构建 driver。
   * @returns 移除该工厂的取消订阅函数。
   */
  registerDriver(factory: (options: AgentOptions) => AgentDriver): () => void {
    return this.ctx.effect(() => {
      this.drivers.push(factory)
      return () => {
        const index = this.drivers.lastIndexOf(factory)
        if (index >= 0) this.drivers.splice(index, 1)
      }
    }, 'agents.registerDriver()')
  }

  /**
   * 在独立的 fiber 上创建一个 agent，并启动最近的 driver 工厂。
   * setup 在发布之前运行，因此 setup 失败不会改动注册表。
   * @param options - 身份、父 agent、不透明的 driver 负载，以及可选的 setup。
   * @returns 拥有这个新 agent 的 handle。
   */
  async create(options: AgentOptions): Promise<AgentHandle> {
    const factory = this.drivers[this.drivers.length - 1]
    if (!factory) {
      throw new AgentError(
        'AGENT_NO_DRIVER',
        'no agent driver registered: call registerDriver(factory) before create()',
      )
    }

    const id = options.id ?? brandString<AgentId>(`agent-${++this.counter}`)
    if (this.agents.has(id)) throw new AgentError('AGENT_DUPLICATE', `agent "${id}" already exists`)
    // 每个 agent 一个 scope：给了父作用域就嵌在它下面，否则挂在 service context 下。
    const scope = options.parent === undefined
      ? createScope(this.ctx, `agent:${id}`)
      : options.parent.child(`agent:${id}`)
    const fiber = scope.ctx.fiber
    await fiber

    const agent = new AgentRuntime({
      id,
      ctx: fiber.ctx,
      fiber,
      publisher: this.ctx,
      onDispose: (disposed) => {
        if (this.agents.get(disposed.id) === disposed) this.agents.delete(disposed.id)
      },
    })

    let published = false
    try {
      // setup 必须完成，agent 才会出现在 list() 中。
      if (options.setup) await options.setup(fiber.ctx, agent)
      const driver = factory(options)
      this.agents.set(id, agent)
      published = true
      agent.start(driver)
      return agent.handle
    } catch (error) {
      await agent.abortCreate(published)
      throw error
    }
  }

  /**
   * 对现有 agent 与后续创建的 agent 依次执行回调。
   * @param listener - agent 创建或已存在时调用。
   * @returns 取消后续监听的 disposer。
   */
  each(listener: (agent: Agent) => void): () => void {
    for (const agent of this.agents.values()) listener(agent)
    return this.ctx.on('agent/created', listener)
  }

  /**
   * 查找一个活跃 agent。
   * @param id - `create()` 返回的 agent id。
   * @returns 该 agent；没有活跃 agent 使用该 id 时为 undefined。
   */
  get(id: AgentId): Agent | undefined {
    return this.agents.get(id)
  }

  /**
   * 全部活跃 agent，按创建顺序。
   * @returns 新数组；修改它不影响注册表。
   */
  list(): readonly Agent[] {
    return [...this.agents.values()]
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `AgentRegistry` service 提供的 agent 注册表。 */
    agents: AgentRegistry
  }
}

export default AgentRegistry
