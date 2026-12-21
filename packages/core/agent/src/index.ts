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
 * 归属图里本包用到的那一部分：只连边，不查询。
 *
 * 归属图属于 `@new-harness/agent-relation`，本包不依赖它：服务缺席时这层
 * 关系就不存在，创建本身不受影响。
 */
interface RelationLinks {
  /**
   * 连一条父 → 子的归属边。
   * @param parent - 父 agent 的身份。
   * @param child - 子 agent 的身份。
   * @returns 摘除这条边的幂等 disposer；由子 agent 的域持有。
   */
  link(parent: AgentId, child: AgentId): () => void
}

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
   * @param options - 身份、父 agent 或挂载域、不透明的 driver 负载，以及可选的 setup。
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
    // 每个 agent 一个域：有父 agent 就嵌在父域下，其次是调用方给的域，最后才是 service context。
    const mount = options.parent !== undefined ? options.parent.scope.ctx : options.domain?.ctx ?? this.ctx
    const scope = createScope(mount, `agent:${id}`)
    const fiber = scope.ctx.fiber
    await fiber

    const agent = new AgentRuntime({
      id,
      scope,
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
      // 归属边在发布之前连：归属图拒绝时整笔回滚，注册表里不会出现这个 id。
      if (options.parent !== undefined) this.linkParent(fiber.ctx, options.parent.id, id)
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
   * 在归属图里连一条父 → 子的边，并把摘除权交给子 agent 的域。
   *
   * 服务缺席时跳过：这层关系不存在，创建本身不受影响。连边或挂摘除权时
   * 抛错都由调用方的创建事务回滚，已建的 fiber 连同这条边一起拆掉。
   * @param owner - 子 agent 的域 context；它的 fiber 销毁时摘除这条边。
   * @param parent - 父 agent 的身份。
   * @param child - 子 agent 的身份。
   */
  private linkParent(owner: Context, parent: AgentId, child: AgentId): void {
    const relations = this.ctx.get('agentRelations') as RelationLinks | undefined
    if (relations === undefined) return
    const release = relations.link(parent, child)
    owner.effect(() => release, `agent:${child}:relation`)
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

  /**
   * 取一个活跃 agent 的命令面，供宿主插件在会话之外投递输入（例如事件触发）。
   *
   * 返回的是同一个 handle：send/cancel 的语义与创建方拿到的完全一致。
   * @param id - agent id。
   * @returns 命令面；没有活跃 agent 使用该 id 时为 undefined。
   */
  handleOf(id: AgentId): AgentHandle | undefined {
    return this.agents.get(id)?.handle
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `AgentRegistry` service 提供的 agent 注册表。 */
    agents: AgentRegistry
  }
}

export default AgentRegistry
