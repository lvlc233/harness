/**
 * Subagent service（`ctx.subagents`）：一次 activation 就是一次子 agent 执行。
 *
 * 本层持有父子树、深度、投递与 child-first 释放；创建子 agent 与解释结果
 * 由 provider 负责。关系不是一条记录，而是这棵运行时的树：dispose 一次
 * activation 只影响这次执行，父被销毁时先释放后代。
 *
 * @module @new-harness/subagent
 */

import { brandString } from '@new-harness/brand'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { Agent, AgentHandle, AgentId } from '@new-harness/agent'
import type { ActivationId, StartActivationOptions, SubagentActivation, SubagentProvider } from './types.ts'
import { SubagentError } from './types.ts'

export * from './types.ts'

/** 一个已发布的 activation 及其运行时状态。 */
interface ActivationNode {
  readonly activation: SubagentActivation
  readonly parent: Agent
  readonly child: AgentHandle
  disposed: boolean
}

/**
 * 抛出一个 subagent 错误。
 * @param code - 错误码。
 * @param message - 人类可读说明。
 */
function fail(code: 'SUBAGENT_INVALID' | 'SUBAGENT_NO_PROVIDER' | 'SUBAGENT_DEPTH_EXCEEDED' | 'SUBAGENT_DUPLICATE_CHILD' | 'SUBAGENT_DISPOSED', message: string): never {
  throw new SubagentError(code, message)
}

/** 挂载为 `ctx.subagents` 的 subagent 运行时。 */
export class SubagentRuntime extends Service {
  /** 依赖 agent 注册表，用来确认父仍然存活。 */
  static inject = ['agents']

  /** 已注册的后端，按注册顺序。 */
  private readonly providers = new Map<string, SubagentProvider>()

  /** activation 身份 → 节点。 */
  private readonly nodes = new Map<ActivationId, ActivationNode>()

  /** 子 agent 身份 → 节点；同一时刻一个子只允许一次 activation。 */
  private readonly byChild = new Map<string, ActivationNode>()

  /** 父 agent 身份 → 直接子 activation。 */
  private readonly children = new Map<string, ActivationNode[]>()

  /** agent 身份 → 树深度；根为 0。 */
  private readonly depths = new Map<string, number>()

  private counter = 0

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'subagents')
    const children = this.children
    const byChild = this.byChild
    const depths = this.depths
    this.ctx.on('agent/disposed', (agent) => {
      const id = String(agent.id)
      const node = byChild.get(id)
      if (node !== undefined) {
        // 子 agent 被外部销毁：只摘掉记录，不重复 dispose。
        node.disposed = true
        this.nodes.delete(node.activation.id)
        byChild.delete(id)
        const siblings = children.get(String(node.activation.parentId))
        if (siblings !== undefined) {
          const index = siblings.indexOf(node)
          if (index >= 0) siblings.splice(index, 1)
          if (siblings.length === 0) children.delete(String(node.activation.parentId))
        }
        depths.delete(id)
      }
      // 父 agent 被销毁：先释放它的全部后代。
      if (children.has(id)) void this.disposeDescendants(agent.id)
    })
  }

  /**
   * 注册一个子 agent 后端；同一名字只能注册一次。
   * @param provider - 后端实现。
   * @returns 注销该后端的 disposer。
   */
  registerProvider(provider: SubagentProvider): () => void {
    if (provider.name.length === 0) {
      fail('SUBAGENT_INVALID', 'subagent provider needs a non-empty name')
    }
    if (this.providers.has(provider.name)) {
      fail('SUBAGENT_INVALID', `subagent provider "${provider.name}" is already registered`)
    }
    this.providers.set(provider.name, provider)
    const providers = this.providers
    return () => {
      if (providers.get(provider.name) === provider) providers.delete(provider.name)
    }
  }

  /**
   * 启动一次子 agent 执行。
   * @param options - 父 agent、任务与可选限制。
   * @returns 本次执行的 activation 句柄。
   */
  async startActivation(options: StartActivationOptions): Promise<SubagentActivation> {
    const parent = options.parent
    if (typeof options.prompt !== 'string' || options.prompt.length === 0) {
      fail('SUBAGENT_INVALID', 'subagent prompt must be a non-empty string')
    }
    if (this.ctx.agents.get(parent.id) !== parent) {
      fail('SUBAGENT_INVALID', `parent agent "${parent.id}" is not live`)
    }
    const provider = options.provider === undefined
      ? this.providers.values().next().value
      : this.providers.get(options.provider)
    if (provider === undefined) {
      fail('SUBAGENT_NO_PROVIDER', options.provider === undefined
        ? 'no subagent provider is registered'
        : `no subagent provider named "${options.provider}"`)
    }
    const parentId = String(parent.id)
    const depth = (this.depths.get(parentId) ?? 0) + 1
    const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY
    if (depth > maxDepth) {
      fail(
        'SUBAGENT_DEPTH_EXCEEDED',
        `subagent depth ${depth} exceeds maxDepth ${maxDepth}`,
      )
    }

    const run = await provider.start({
      parent,
      prompt: options.prompt,
      ...(options.label === undefined ? {} : { label: options.label }),
      depth,
      ...(options.route === undefined ? {} : { route: options.route }),
      ...(options.parentSessionId === undefined ? {} : { parentSessionId: options.parentSessionId }),
      ...(options.preset === undefined ? {} : { preset: options.preset }),
    })
    const childId = String(run.child.agent.id)
    if (this.byChild.has(childId)) {
      await run.child.dispose()
      fail('SUBAGENT_DUPLICATE_CHILD', `child agent "${childId}" already has a live activation`)
    }

    this.counter += 1
    const id = brandString<ActivationId>(`activation-${this.counter}`)
    const child = run.child
    const state = this
    let disposed = false
    const activation: SubagentActivation = Object.freeze({
      id,
      parentId: parent.id,
      childId: child.agent.id,
      name: options.label ?? childId,
      depth,
      ...((run.preset ?? options.preset) === undefined ? {} : { preset: run.preset ?? options.preset }),
      result: run.result,
      send: (content: string): void => {
        if (disposed) fail('SUBAGENT_DISPOSED', `activation "${id}" is disposed`)
        child.send({ content, source: 'parent' })
      },
      sendAndWait: async (content: string) => {
        if (disposed) fail('SUBAGENT_DISPOSED', `activation "${id}" is disposed`)
        if (run.send === undefined) fail('SUBAGENT_INVALID', 'this subagent provider does not support multi-turn sends')
        return await run.send(content)
      },
      interrupt: (): void => {
        if (disposed) fail('SUBAGENT_DISPOSED', `activation "${id}" is disposed`)
        child.cancel({ kind: 'parent' })
      },
      dispose: async (): Promise<void> => {
        if (disposed) return
        disposed = true
        await state.disposeNode(id)
      },
    })

    const node: ActivationNode = { activation, parent, child, disposed: false }
    state.nodes.set(id, node)
    state.byChild.set(childId, node)
    state.depths.set(childId, depth)
    const siblings = state.children.get(parentId)
    if (siblings === undefined) state.children.set(parentId, [node])
    else siblings.push(node)
    state.ctx.emit('subagent/started', activation)
    return activation
  }

  /**
   * 全部活跃 activation。
   * @returns 冻结数组。
   */
  list(): readonly SubagentActivation[] {
    return Object.freeze([...this.nodes.values()].map((node) => node.activation))
  }

  /**
   * 停止一个子 agent。
   * @param childId - 子 agent id。
   * @returns 是否存在并停止。
   */
  async stop(childId: string): Promise<boolean> {
    const node = this.byChild.get(childId)
    if (node === undefined) return false
    await node.activation.dispose()
    return true
  }

  /**
   * 某个父 agent 的直接子 activation，按启动顺序。
   * @param parentId - 父 agent 身份。
   * @returns 冻结的 activation 数组。
   */
  childrenOf(parentId: AgentId): readonly SubagentActivation[] {
    return Object.freeze((this.children.get(String(parentId)) ?? []).map((node) => node.activation))
  }

  /**
   * 某个子 agent 当前的 activation。
   * @param childId - 子 agent 身份。
   * @returns activation；没有时为 undefined。
   */
  activationOf(childId: AgentId): SubagentActivation | undefined {
    return this.byChild.get(String(childId))?.activation
  }

  /**
   * 某个 agent 在树里的深度；未登记时为 undefined。
   * @param agentId - agent 身份。
   * @returns 深度。
   */
  depthOf(agentId: AgentId): number | undefined {
    return this.depths.get(String(agentId))
  }

  /**
   * 释放某个父 agent 的全部后代，先深后浅。
   * @param parentId - 父 agent 身份。
   */
  async disposeDescendants(parentId: AgentId): Promise<void> {
    const nodes: ActivationNode[] = []
    const collect = (id: string): void => {
      for (const node of this.children.get(id) ?? []) {
        collect(String(node.activation.childId))
        nodes.push(node)
      }
    }
    collect(String(parentId))
    nodes.sort((left, right) => right.activation.depth - left.activation.depth)
    for (const node of nodes) await node.activation.dispose()
  }

  /**
   * 移除并释放一个 activation 节点。
   * @param id - activation 身份。
   */
  async disposeNode(id: ActivationId): Promise<void> {
    const node = this.nodes.get(id)
    if (node === undefined || node.disposed) return
    node.disposed = true
    this.nodes.delete(id)
    this.byChild.delete(String(node.activation.childId))
    this.depths.delete(String(node.activation.childId))
    const parentKey = String(node.activation.parentId)
    const siblings = this.children.get(parentKey)
    if (siblings !== undefined) {
      const index = siblings.indexOf(node)
      if (index >= 0) siblings.splice(index, 1)
      if (siblings.length === 0) this.children.delete(parentKey)
    }
    await node.child.dispose()
    this.ctx.emit('subagent/stopped', node.activation)
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `SubagentRuntime` service 提供的子 agent 执行管理。 */
    subagents: SubagentRuntime
  }

  interface Events {
    /** 一个 activation 发布后发出。 */
    'subagent/started'(activation: SubagentActivation): void
    /** 一个 activation 释放后发出。 */
    'subagent/stopped'(activation: SubagentActivation): void
  }
}

export default SubagentRuntime
