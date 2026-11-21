/**
 * Agent service: registers the `agents` service (`ctx.agents`), owns the live
 * registry, and delegates creation to the newest registered driver factory.
 *
 * The runtime state machine lives in `internal.ts`; the public contract is
 * re-exported from `types.ts` and `runtime-types.ts`.
 *
 * @module harness/agent
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import { AgentError } from './types.ts'
import type { Agent, AgentHandle, AgentOptions } from './types.ts'
import type { AgentDriver } from './runtime-types.ts'
import { AgentRuntime } from './internal.ts'

export * from './types.ts'
export * from './runtime-types.ts'

/**
 * The agent registry mounted as `ctx.agents`. It owns live runtimes, the
 * driver-factory stack, and the creation transaction (fiber, setup,
 * publication, rollback).
 *
 * Drivers are registered from outside; without one, `create()` rejects with
 * `AGENT_NO_DRIVER`.
 */
export class AgentRegistry extends Service {
  private agents = new Map<string, AgentRuntime>()
  private drivers: Array<(options: AgentOptions) => AgentDriver> = []
  private counter = 0

  /**
   * Provide the `agents` service on this context.
   * @param ctx - the context that owns the service and its driver factories.
   */
  constructor(ctx: Context) {
    super(ctx, 'agents')
  }

  /**
   * Register one driver factory on the plugin fiber.
   * @param factory - builds the driver for one creation.
   * @returns an unsubscribe function that removes this factory.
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
   * Create one agent on its own fiber and start the newest driver factory.
   * Setup runs before publication, so a setup failure leaves the registry
   * unchanged.
   * @param options - identity, opaque driver payload, and optional setup.
   * @returns the handle that owns the new agent.
   */
  async create(options: AgentOptions): Promise<AgentHandle> {
    const factory = this.drivers[this.drivers.length - 1]
    if (!factory) {
      throw new AgentError(
        'AGENT_NO_DRIVER',
        'no agent driver registered: call registerDriver(factory) before create()',
      )
    }

    const id = `agent-${++this.counter}`
    // One fiber per agent: everything registered through agent.ctx lives and
    // dies with this fiber.
    const fiber = this.ctx.use({ name: `agent:${id}`, apply() {} })
    await fiber

    const agent = new AgentRuntime({
      id,
      sessionId: options.sessionId,
      parent: options.parent,
      ctx: fiber.ctx,
      fiber,
      publisher: this.ctx,
      onDispose: (disposed) => {
        if (this.agents.get(disposed.id) === disposed) this.agents.delete(disposed.id)
      },
    })

    let published = false
    try {
      // setup must finish before the agent becomes visible in list()/roots().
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
   * Look up a live agent.
   * @param id - agent id returned by `create()`.
   * @returns the agent, or undefined when no live agent has that id.
   */
  get(id: string): Agent | undefined {
    return this.agents.get(id)
  }

  /**
   * All live agents, in creation order.
   * @returns a fresh array; mutating it does not affect the registry.
   */
  list(): readonly Agent[] {
    return [...this.agents.values()]
  }

  /**
   * Agents without a parent, in creation order.
   * @returns a fresh array of root agents, parents excluded.
   */
  roots(): readonly Agent[] {
    return [...this.agents.values()].filter((agent) => agent.parent === undefined)
  }
}

declare module 'cordis' {
  interface Context {
    /** The agent registry provided by the `AgentRegistry` service. */
    agents: AgentRegistry
  }
}

export default AgentRegistry
