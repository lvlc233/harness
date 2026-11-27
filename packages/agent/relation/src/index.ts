/**
 * 归属图 service（`ctx.agentRelations`）：agent 之间的运行时单父树。
 *
 * 本包只存边、校验形状、派生查询并广播事件。它不拥有节点，不调用 `dispose()`，
 * 也不监听 agent 生命周期：节点属于创建它们的层，清理归建立方。深度、祖先、
 * 后代都是按边现算的派生量，不另存一份状态。
 *
 * @module @new-harness/agent-relation
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { AgentId } from '@new-harness/agent'
import { AgentRelationError } from './types.ts'
import type { AgentRelation } from './types.ts'

export * from './types.ts'

/** 挂载为 `ctx.agentRelations` 的归属图。 */
export class AgentRelationRegistry extends Service {
  /** 子 agent 身份 → 入边；一个子同时只有一条边。 */
  private readonly byChild = new Map<string, AgentRelation>()

  /** 父 agent 身份 → 出边，按 `link()` 顺序。 */
  private readonly children = new Map<string, AgentRelation[]>()

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'agentRelations')
  }

  /**
   * 建立一条父子归属边。
   * @param parent - 父 agent 身份。
   * @param child - 子 agent 身份；同时只能有一个父。
   * @param meta - 建立方附带的数据；原样保存。
   * @returns 摘除这条边的幂等 disposer；重复调用无副作用。
   */
  link(parent: AgentId, child: AgentId, meta?: Readonly<Record<string, unknown>>): () => void {
    const parentKey = String(parent)
    const childKey = String(child)
    if (parentKey === childKey) {
      throw new AgentRelationError('RELATION_SELF', `agent "${parentKey}" cannot own itself`)
    }
    if (this.byChild.has(childKey)) {
      throw new AgentRelationError(
        'RELATION_DUPLICATE_PARENT',
        `agent "${childKey}" already has a parent`,
      )
    }
    // child 若已是 parent 的祖先，这条边就会闭合成环，因此在写入前拒绝。
    for (let cursor: string | undefined = parentKey; cursor !== undefined; cursor = this.parentKeyOf(cursor)) {
      if (cursor === childKey) {
        throw new AgentRelationError(
          'RELATION_CYCLE',
          `linking "${parentKey}" to "${childKey}" would close a cycle`,
        )
      }
    }

    const relation: AgentRelation = Object.freeze({
      kind: 'owner',
      parent,
      child,
      at: Date.now(),
      ...(meta === undefined ? {} : { meta }),
    })
    this.byChild.set(childKey, relation)
    const siblings = this.children.get(parentKey)
    if (siblings === undefined) this.children.set(parentKey, [relation])
    else siblings.push(relation)
    this.ctx.emit('agent-relation/linked', relation)

    const registry = this
    let released = false
    return () => {
      // 重复调用只摘一次；边被更晚的 link 替换后，旧 disposer 不动新边。
      if (released) return
      released = true
      registry.unlink(relation)
    }
  }

  /**
   * 查一个 agent 的父。
   * @param child - 子 agent 身份。
   * @returns 父 agent 身份；没有入边时为 undefined。
   */
  parentOf(child: AgentId): AgentId | undefined {
    return this.byChild.get(String(child))?.parent
  }

  /**
   * 某个父的直接子，按 `link()` 顺序。
   * @param parent - 父 agent 身份。
   * @returns 冻结的子身份数组；父没有出边时为空数组。
   */
  childrenOf(parent: AgentId): readonly AgentId[] {
    return Object.freeze((this.children.get(String(parent)) ?? []).map((relation) => relation.child))
  }

  /**
   * 一个 agent 的祖先，从近到远。
   * @param agent - 起始 agent 身份。
   * @returns 冻结的祖先数组；没有父时为空数组。
   */
  ancestorsOf(agent: AgentId): readonly AgentId[] {
    const ancestors: AgentId[] = []
    const seen = new Set<string>([String(agent)])
    let relation = this.byChild.get(String(agent))
    while (relation !== undefined) {
      const parentKey = String(relation.parent)
      // 环保护：图按约定无环，这里仍然不让遍历无限走下去。
      if (seen.has(parentKey)) break
      seen.add(parentKey)
      ancestors.push(relation.parent)
      relation = this.byChild.get(parentKey)
    }
    return Object.freeze(ancestors)
  }

  /**
   * 一个 agent 的全部后代，父先子后、深度优先。
   * @param agent - 起始 agent 身份。
   * @returns 冻结的后代数组；不含起始 agent 自身；无后代时为空数组。
   */
  descendantsOf(agent: AgentId): readonly AgentId[] {
    const descendants: AgentId[] = []
    const seen = new Set<string>([String(agent)])
    const walk = (key: string): void => {
      for (const relation of this.children.get(key) ?? []) {
        const childKey = String(relation.child)
        // 环保护：已经走过的节点不再进入，避免重复与无限递归。
        if (seen.has(childKey)) continue
        seen.add(childKey)
        descendants.push(relation.child)
        walk(childKey)
      }
    }
    walk(String(agent))
    return Object.freeze(descendants)
  }

  /**
   * 一个 agent 的树深度：沿父链计数，没有父为 0。
   * @param agent - agent 身份。
   * @returns 深度；每次按边现算。
   */
  depthOf(agent: AgentId): number {
    let depth = 0
    const seen = new Set<string>([String(agent)])
    let relation = this.byChild.get(String(agent))
    while (relation !== undefined) {
      const parentKey = String(relation.parent)
      if (seen.has(parentKey)) break
      seen.add(parentKey)
      depth += 1
      relation = this.byChild.get(parentKey)
    }
    return depth
  }

  /**
   * 全部归属边，按 child 的建立顺序。
   * @returns 冻结的边数组。
   */
  relations(): readonly AgentRelation[] {
    return Object.freeze([...this.byChild.values()])
  }

  /**
   * 读一个节点的父 key，供父链遍历使用。
   * @param key - 节点 key。
   * @returns 父 key；没有入边时为 undefined。
   */
  private parentKeyOf(key: string): string | undefined {
    const relation = this.byChild.get(key)
    return relation === undefined ? undefined : String(relation.parent)
  }

  /**
   * 摘除一条边并广播；只在该边仍是当前入边时生效。
   * @param relation - 要摘除的边。
   */
  private unlink(relation: AgentRelation): void {
    const childKey = String(relation.child)
    if (this.byChild.get(childKey) !== relation) return
    this.byChild.delete(childKey)
    const parentKey = String(relation.parent)
    const siblings = this.children.get(parentKey)
    if (siblings !== undefined) {
      const index = siblings.indexOf(relation)
      if (index >= 0) siblings.splice(index, 1)
      if (siblings.length === 0) this.children.delete(parentKey)
    }
    this.ctx.emit('agent-relation/unlinked', relation)
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `AgentRelationRegistry` service 提供的归属图。 */
    agentRelations: AgentRelationRegistry
  }

  interface Events {
    /** 一条归属边建立后发出。 */
    'agent-relation/linked'(relation: AgentRelation): void
    /** 一条归属边被摘除后发出。 */
    'agent-relation/unlinked'(relation: AgentRelation): void
  }
}

export default AgentRelationRegistry
