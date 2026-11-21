/**
 * Relation service：在 agent 之间维护带 `kind` 的有向边，把「父子/委派」（sub）
 * 与 workflow 等关系放进同一份契约；agent 本身不持有任何关系字段。
 *
 * 边只存在于内存：本模块不做图算法库，也不做持久化。存储、约束与查询都在
 * `RelationRegistry`，对外契约的形状来自 `types.ts`。
 *
 * @module @new-harness/relation
 */

import type { AgentId } from '@new-harness/agent'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import { RelationError, SUB_RELATION } from './types.ts'
import type { Relation, RelationQuery } from './types.ts'

export * from './types.ts'

/** 边的存储键分隔符：kind 不含空白，用 NUL 避免不同字段拼出同一个键。 */
const KEY_SEPARATOR = '\u0000'

/**
 * 校验一条待建立的边。
 *
 * 校验失败一律抛 {@link RelationError}（`RELATION_INVALID`），且不落边。
 * @param from - 边的起点。
 * @param to - 边的终点。
 * @param kind - 关系类型。
 */
function validateEdge(from: AgentId, to: AgentId, kind: string): void {
  if (typeof from !== 'string' || from.length === 0) {
    throw new RelationError('RELATION_INVALID', 'relation "from" must be a non-empty agent id')
  }
  if (typeof to !== 'string' || to.length === 0) {
    throw new RelationError('RELATION_INVALID', 'relation "to" must be a non-empty agent id')
  }
  if (from === to) {
    throw new RelationError('RELATION_INVALID', `agent "${from}" cannot relate to itself`)
  }
  if (typeof kind !== 'string' || kind.length === 0 || /\s/.test(kind)) {
    throw new RelationError(
      'RELATION_INVALID',
      `relation kind "${kind}" must be non-empty and contain no whitespace`,
    )
  }
}

/**
 * 边在单个注册表内的唯一存储键。
 * @param from - 边的起点。
 * @param to - 边的终点。
 * @param kind - 关系类型。
 * @returns `from`、`to`、`kind` 以 NUL 拼接的键。
 */
function edgeKey(from: AgentId, to: AgentId, kind: string): string {
  return `${from}${KEY_SEPARATOR}${to}${KEY_SEPARATOR}${kind}`
}

/**
 * 关系边的稳定排序：先按建立时间，再按 kind、from、to 的字符串序。
 * @param left - 参与比较的边。
 * @param right - 参与比较的边。
 * @returns 负数表示 left 在前，正数表示 right 在前，0 表示等价。
 */
function compareRelations(left: Relation, right: Relation): number {
  if (left.at !== right.at) return left.at - right.at
  if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1
  if (left.from !== right.from) return left.from < right.from ? -1 : 1
  if (left.to !== right.to) return left.to < right.to ? -1 : 1
  return 0
}

/**
 * 对 agent id 去重并按字符串升序排列。
 * @param ids - 可能重复的 agent id。
 * @returns 去重排序后的新数组。
 */
function sortIds(ids: readonly AgentId[]): readonly AgentId[] {
  return [...new Set(ids)].sort()
}

/**
 * sub 单父约束：`to` 不能已经有 sub 父边。
 * @param edges - 当前全部边。
 * @param to - 即将成为子节点的 agent。
 */
function assertSingleParent(edges: Map<string, Relation>, to: AgentId): void {
  for (const edge of edges.values()) {
    if (edge.kind === SUB_RELATION && edge.to === to) {
      throw new RelationError(
        'RELATION_PARENT_EXISTS',
        `agent "${to}" already has sub parent "${edge.from}"`,
      )
    }
  }
}

/**
 * sub 无环约束：从 `to` 沿 sub 出边是否已经能回到 `from`。
 * @param edges - 当前全部边。
 * @param from - 边的起点。
 * @param to - 边的终点。
 */
function assertAcyclic(edges: Map<string, Relation>, from: AgentId, to: AgentId): void {
  const pending: AgentId[] = [to]
  const seen = new Set<AgentId>()
  while (pending.length > 0) {
    const current = pending.pop()!
    if (current === from) {
      throw new RelationError(
        'RELATION_CYCLE',
        `relation "${from}" -> "${to}" would close a sub cycle`,
      )
    }
    if (seen.has(current)) continue
    seen.add(current)
    for (const edge of edges.values()) {
      if (edge.kind === SUB_RELATION && edge.from === current) pending.push(edge.to)
    }
  }
}

/**
 * 挂载为 `ctx.relations` 的关系注册表。
 *
 * 边以 `{ from, to, kind }` 为唯一键；`sub` 是默认 kind，额外要求 `to` 单父
 * 且不成环。`agent/disposed` 触发时，本服务在自身 fiber 上清掉所有涉及该
 * agent 的边。
 */
export class RelationRegistry extends Service {
  /** 依赖 agent 注册表：roots 与自动清理都要用。 */
  static inject = ['agents']

  /** 全部边，按存储键索引；插入顺序不参与任何公开结果。 */
  private edges = new Map<string, Relation>()

  /**
   * 在本 context 上提供 `relations` service，并在 service fiber 上监听 agent 销毁。
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'relations')
    // 监听注册在 service 自己的 fiber 上：service 卸载时随之解除。
    this.ctx.on('agent/disposed', (agent) => {
      for (const [key, edge] of this.edges) {
        if (edge.from === agent.id || edge.to === agent.id) this.edges.delete(key)
      }
    })
  }

  /**
   * 建立一条有向边，并返回移除它的 disposer。
   *
   * `kind` 缺省为 {@link SUB_RELATION}；`sub` 额外要求 `to` 没有其它父、且不会
   * 沿 sub 出边成环。任何校验失败都不落边。
   * @param from - 边的起点。
   * @param to - 边的终点；不能与 `from` 相同。
   * @param kind - 关系类型；非空且不含空白，默认 {@link SUB_RELATION}。
   * @returns 移除这条边的 disposer；重复调用或边已被删除时无副作用。
   */
  relate(from: AgentId, to: AgentId, kind: string = SUB_RELATION): () => void {
    validateEdge(from, to, kind)
    const key = edgeKey(from, to, kind)
    if (this.edges.has(key)) {
      throw new RelationError(
        'RELATION_DUPLICATE',
        `relation "${from}" -[${kind}]-> "${to}" already exists`,
      )
    }
    if (kind === SUB_RELATION) {
      assertSingleParent(this.edges, to)
      assertAcyclic(this.edges, from, to)
    }

    const relation: Relation = Object.freeze({ from, to, kind, at: Date.now() })
    this.edges.set(key, relation)
    let removed = false
    return () => {
      // 幂等：重复调用只处理一次。
      if (removed) return
      removed = true
      // 只删这一次建立的边：期间被 unrelate 后又重建的边不去碰。
      if (this.edges.get(key) === relation) this.edges.delete(key)
    }
  }

  /**
   * 删除一条边。
   * @param from - 边的起点。
   * @param to - 边的终点。
   * @param kind - 关系类型；默认 {@link SUB_RELATION}。
   * @returns 边存在并删除时为 true；不存在时为 false，不抛错。
   */
  unrelate(from: AgentId, to: AgentId, kind: string = SUB_RELATION): boolean {
    return this.edges.delete(edgeKey(from, to, kind))
  }

  /**
   * 是否存在该边。
   * @param from - 边的起点。
   * @param to - 边的终点。
   * @param kind - 关系类型；默认 {@link SUB_RELATION}。
   * @returns 边存在时为 true。
   */
  has(from: AgentId, to: AgentId, kind: string = SUB_RELATION): boolean {
    return this.edges.has(edgeKey(from, to, kind))
  }

  /**
   * 查询与某个 agent 相关的边。
   *
   * 结果按 `(at, kind, from, to)` 排序并冻结；调用方不能借返回数组改动内部状态。
   * @param agent - 作为查询锚点的 agent id。
   * @param query - 可选的 kind 过滤与方向；方向默认 'out'。
   * @returns 匹配的边，按建立时间与字段序排列的只读数组。
   */
  relations(agent: AgentId, query: RelationQuery = {}): readonly Relation[] {
    const direction = query.direction ?? 'out'
    const found: Relation[] = []
    for (const edge of this.edges.values()) {
      if (query.kind !== undefined && edge.kind !== query.kind) continue
      const outgoing = edge.from === agent
      const incoming = edge.to === agent
      if (direction === 'out' && !outgoing) continue
      if (direction === 'in' && !incoming) continue
      if (direction === 'both' && !outgoing && !incoming) continue
      found.push(edge)
    }
    found.sort(compareRelations)
    return Object.freeze(found)
  }

  /**
   * 入边来源：谁把该 agent 当作目标（例如 `parents(id)` 即谁把 id 当子）。
   * @param agent - 目标 agent id。
   * @param kind - 只看某一种关系；缺省返回全部。
   * @returns 去重并按字符串升序排列的来源 id。
   */
  parents(agent: AgentId, kind?: string): readonly AgentId[] {
    const parents: AgentId[] = []
    for (const edge of this.edges.values()) {
      if (edge.to !== agent) continue
      if (kind !== undefined && edge.kind !== kind) continue
      parents.push(edge.from)
    }
    return sortIds(parents)
  }

  /**
   * 出边目标：该 agent 指向谁。
   * @param agent - 起点 agent id。
   * @param kind - 只看某一种关系；缺省返回全部。
   * @returns 去重并按字符串升序排列的目标 id。
   */
  children(agent: AgentId, kind?: string): readonly AgentId[] {
    const children: AgentId[] = []
    for (const edge of this.edges.values()) {
      if (edge.from !== agent) continue
      if (kind !== undefined && edge.kind !== kind) continue
      children.push(edge.to)
    }
    return sortIds(children)
  }

  /**
   * 活跃 agent 中没有该 kind 入边的那些，即该关系下的根。
   * @param kind - 关系类型；默认 {@link SUB_RELATION}。
   * @returns 按 id 升序排列的根 agent；已销毁的 agent 不会出现。
   */
  roots(kind: string = SUB_RELATION): readonly AgentId[] {
    const incoming = new Set<AgentId>()
    for (const edge of this.edges.values()) {
      if (edge.kind === kind) incoming.add(edge.to)
    }
    const roots: AgentId[] = []
    for (const agent of this.ctx.agents.list()) {
      if (!incoming.has(agent.id)) roots.push(agent.id)
    }
    return sortIds(roots)
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `RelationRegistry` service 提供的 agent 关系注册表。 */
    relations: RelationRegistry
  }
}

export default RelationRegistry
