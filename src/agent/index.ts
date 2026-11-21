import type { Component, Context } from 'cordis'
import { AgentError } from './types.ts'
import type { Agent, AgentDriver, AgentHandle, AgentOptions, AgentsService } from './types.ts'
import { AgentRuntime } from './internal.ts'

export * from './types.ts'

class AgentsServiceImpl implements AgentsService {
  #ctx: Context
  #agents = new Map<string, AgentRuntime>()
  #drivers: Array<(options: AgentOptions) => AgentDriver> = []
  #counter = 0

  constructor(ctx: Context) {
    this.#ctx = ctx
  }

  registerDriver(factory: (options: AgentOptions) => AgentDriver): () => void {
    return this.#ctx.effect(() => {
      this.#drivers.push(factory)
      return () => {
        const index = this.#drivers.lastIndexOf(factory)
        if (index >= 0) this.#drivers.splice(index, 1)
      }
    }, 'agents.registerDriver()')
  }

  async create(options: AgentOptions): Promise<AgentHandle> {
    const factory = this.#drivers[this.#drivers.length - 1]
    if (!factory) {
      throw new AgentError(
        'AGENT_NO_DRIVER',
        'no agent driver registered: call registerDriver(factory) before create()',
      )
    }

    const id = `agent-${++this.#counter}`
    // One fiber per agent: everything registered through agent.ctx lives and
    // dies with this fiber.
    const fiber = this.#ctx.use({ name: `agent:${id}`, apply() {} })
    await fiber

    const agent = new AgentRuntime({
      id,
      sessionId: options.sessionId,
      parent: options.parent,
      ctx: fiber.ctx,
      fiber,
      publisher: this.#ctx,
      onDispose: (disposed) => {
        if (this.#agents.get(disposed.id) === disposed) this.#agents.delete(disposed.id)
      },
    })

    let published = false
    try {
      // setup must finish before the agent becomes visible in list()/roots().
      if (options.setup) await options.setup(fiber.ctx, agent)
      const driver = factory(options)
      this.#agents.set(id, agent)
      published = true
      agent.start(driver)
      return agent.handle
    } catch (error) {
      await agent.abortCreate(published)
      throw error
    }
  }

  get(id: string): Agent | undefined {
    return this.#agents.get(id)
  }

  list(): readonly Agent[] {
    return [...this.#agents.values()]
  }

  roots(): readonly Agent[] {
    return [...this.#agents.values()].filter((agent) => agent.parent === undefined)
  }
}

/**
 * Agents plugin: `await ctx.use(agentPlugin)` makes `ctx.agents` available.
 * Drivers are registered from outside; without one, `create()` rejects with
 * `AGENT_NO_DRIVER`.
 */
export const agentPlugin: Component = {
  name: 'agents',
  apply(ctx: Context) {
    ctx.provide('agents', new AgentsServiceImpl(ctx))
  },
}
