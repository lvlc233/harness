/**
 * Relation service：在 agent 之间维护带 `kind` 的有向边，并让每种 kind 先被
 * 定义（入边基数、是否允许成环、说明），再被使用；agent 本身不持有任何关系
 * 字段。
 *
 * 关系只存在于内存：本模块不做图算法库，也不做持久化。查询、约束与遍历都在
 * `RelationRegistry`，对外契约的形状来自 `types.ts`。
 *
 * @module @new-harness/relation
 */

import type { AgentId } from '@new-harness/agent'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import { FLOW_RELATION, RelationError, SUB_RELATION } from './types.ts'
import type { Relation, RelationKind, RelationQuery } from './types.ts'

export * from './types.ts'

/** 边的存储键分隔符：kind 不含空白，用 NUL 避免不同字段拼出同一个键。 */
const KEY_SEPARATOR = '\u0000'

/** 内置关系类型：sub 单父且无环，flow 多入边但无环。 */
const BUILTIN_KINDS: readonly RelationKind[] = [
  {
    name: SUB_RELATION,
    cardinality: 'one',
    acyclic: true,
    description: '父子/委派：每个 agent 最多一个 sub 来源，且禁止成环',
  },
  {
    name: FLOW_RELATION,
    cardinality: 'many',
    acyclic: true,
    description: 'workflow 依赖：允许一个节点有多个来源，但禁止成环',
  },
]

/** `relate()` 的可选描述。 */
export interface RelateOptions {
  /** 描述这条边的附加信息；原样冻结保存，relation 层不解释。 */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * 校验一个 kind 名。
 *
 * 校验失败一律抛 {@link RelationError}（`RELATION_INVALID`）。
 * @param kind - 待校验的 kind 名。
 */
function validateKindName(kind: string): void {
  if (typeof kind !== 'string' || kind.length === 0 || /\s/.test(kind)) {
    throw new RelationError(
      'RELATION_INVALID',
      `relation kind "${kind}" must be non-empty and contain no whitespace`,
    )
  }
}

/**
 * 校验一条待建立的边。
 *
 * 校验失败一律抛 {@link RelationError}（`RELATION_INVALID`），且不落边。
 * @param from - 边的起点。
 * @param to - 边的终点。
 */
function validateEdge(from: AgentId, to: AgentId): void {
  if (typeof from !== 'string' || from.length === 0) {
    throw new RelationError('RELATION_INVALID', 'relation "from" must be a non-empty agent id')
  }
  if (typeof to !== 'string' || to.length === 0) {
    throw new RelationError('RELATION_INVALID', 'relation "to" must be a non-empty agent id')
  }
  if (from === to) {
    throw new RelationError('RELATION_INVALID', `agent "${from}" cannot relate to itself`)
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
 * 基数约束：`one` 表示每个目标最多一个来源。
 * @param edges - 当前全部边。
 * @param kind - 关系类型。
 * @param to - 即将成为目标节点的 agent。
 */
function assertSingleParent(edges: Map<string, Relation>, kind: string, to: AgentId): void {
  for (const edge of edges.values()) {
    if (edge.kind === kind && edge.to === to) {
      throw new RelationError(
        'RELATION_PARENT_EXISTS',
        `agent "${to}" already has a "${kind}" parent "${edge.from}"`,
      )
    }
  }
}

/**
 * 无环约束：从 `to` 沿同 kind 出边是否已经能回到 `from`。
 * @param edges - 当前全部边。
 * @param kind - 关系类型。
 * @param from - 边的起点。
 * @param to - 边的终点。
 */
function assertAcyclic(
  edges: Map<string, Relation>,
  kind: string,
  from: AgentId,
  to: AgentId,
): void {
  const pending: AgentId[] = [to]
  const seen = new Set<AgentId>()
  while (pending.length > 0) {
    const current = pending.pop()!
    if (current === from) {
      throw new RelationError(
        'RELATION_CYCLE',
        `relation "${from}" -> "${to}" would close a "${kind}" cycle`,
      )
    }
    if (seen.has(current)) continue
    seen.add(current)
    for (const edge of edges.values()) {
      if (edge.kind === kind && edge.from === current) pending.push(edge.to)
    }
  }
}

/**
 * 挂载为 `ctx.relations` 的关系注册表。
 *
 * 每种 kind 先通过 {@link defineKind} 声明形状；内置 `sub`（单父、无环）与
 * `flow`（多入边、无环）。边以 `{ from, to, kind }` 为唯一键。
 * `agent/disposed` 触发时，本服务在自身 fiber 上清掉所有涉及该 agent 的边。
 */
export class RelationRegistry extends Service {
  /** 依赖 agent 注册表：roots 与自动清理都要用。 */
  static inject = ['agents']

  /** 全部边，按存储键索引；插入顺序不参与任何公开结果。 */
  private edges = new Map<string, Relation>()

  /** 已定义的关系类型，按 name 索引。 */
  private definedKinds = new Map<string, RelationKind>()

  /**
   * 在本 context 上提供 `relations` service，注册内置 kind，并在 service fiber
   * 上监听 agent 销毁。
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'relations')
    for (const kind of BUILTIN_KINDS) {
      this.definedKinds.set(kind.name, Object.freeze({ ...kind }))
    }
    // 监听注册在 service 自己的 fiber 上：service 卸载时随之解除。
    this.ctx.on('agent/disposed', (agent) => {
      for (const [key, edge] of this.edges) {
        if (edge.from === agent.id || edge.to === agent.id) {
          this.edges.delete(key)
          this.ctx.emit('relation/unrelated', edge)
        }
      }
    })
  }

  /**
   * 定义（或覆盖）一种关系类型。
   *
   * 覆盖只影响之后建立的边；已建立的边保留原样。定义随调用方 fiber 释放。
   * @param kind - 关系类型定义。
   * @returns 恢复先前定义的 disposer；先前没有定义时恢复为未定义。
   */
  defineKind(kind: RelationKind): () => void {
    validateKindName(kind.name)
    const stored = Object.freeze({ ...kind })
    const previous = this.definedKinds.get(kind.name)
    this.definedKinds.set(kind.name, stored)
    return this.ctx.effect(() => () => {
      // 只撤销自己那笔，避免覆盖后又被旧 disposer 误删。
      if (this.definedKinds.get(kind.name) !== stored) return
      if (previous === undefined) this.definedKinds.delete(kind.name)
      else this.definedKinds.set(kind.name, previous)
    }, `relations.defineKind(${kind.name})`)
  }

  /**
   * 全部已定义的关系类型，按 name 升序。
   * @returns 冻结的定义数组。
   */
  kinds(): readonly RelationKind[] {
    return Object.freeze([...this.definedKinds.values()].sort((left, right) => (
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    )))
  }

  /**
   * 建立一条有向边，并返回移除它的 disposer。
   *
   * kind 必须已定义；按定义施加基数与无环约束。任何校验失败都不落边。
   * @param from - 边的起点。
   * @param to - 边的终点；不能与 `from` 相同。
   * @param kind - 关系类型；默认 {@link SUB_RELATION}。
   * @param options - 可选的边描述。
   * @returns 移除这条边的 disposer；重复调用或边已被删除时无副作用。
   */
  relate(
    from: AgentId,
    to: AgentId,
    kind: string = SUB_RELATION,
    options: RelateOptions = {},
  ): () => void {
    validateEdge(from, to)
    validateKindName(kind)
    const definition = this.definedKinds.get(kind)
    if (definition === undefined) {
      throw new RelationError('RELATION_UNKNOWN_KIND', `relation kind "${kind}" is not defined`)
    }
    const key = edgeKey(from, to, kind)
    if (this.edges.has(key)) {
      throw new RelationError(
        'RELATION_DUPLICATE',
        `relation "${from}" -[${kind}]-> "${to}" already exists`,
      )
    }
    if (definition.cardinality === 'one') assertSingleParent(this.edges, kind, to)
    if (definition.acyclic === true) assertAcyclic(this.edges, kind, from, to)

    const metadata = options.metadata === undefined ? undefined : Object.freeze({ ...options.metadata })
    const relation: Relation = Object.freeze({
      from,
      to,
      kind,
      at: Date.now(),
      ...(metadata === undefined ? {} : { metadata }),
    })
    this.edges.set(key, relation)
    this.ctx.emit('relation/related', relation)
    let removed = false
    return () => {
      // 幂等：重复调用只处理一次。
      if (removed) return
      removed = true
      // 只删这一次建立的边：期间被 unrelate 后又重建的边不去碰。
      if (this.edges.get(key) === relation) {
        this.edges.delete(key)
        this.ctx.emit('relation/unrelated', relation)
      }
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
    const key = edgeKey(from, to, kind)
    const relation = this.edges.get(key)
    if (relation === undefined) return false
    this.edges.delete(key)
    this.ctx.emit('relation/unrelated', relation)
    return true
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
   * 沿给定 kind 的入边向上遍历，返回所有可达来源（不含自身）。
   * @param agent - 起点 agent id。
   * @param kind - 关系类型；默认 {@link SUB_RELATION}。
   * @returns 去重并按字符串升序排列的来源 id。
   */
  ancestors(agent: AgentId, kind: string = SUB_RELATION): readonly AgentId[] {
    const found: AgentId[] = []
    const seen = new Set<AgentId>([agent])
    const pending: AgentId[] = [agent]
    while (pending.length > 0) {
      const current = pending.pop()!
      for (const edge of this.edges.values()) {
        if (edge.kind !== kind || edge.to !== current || seen.has(edge.from)) continue
        seen.add(edge.from)
        found.push(edge.from)
        pending.push(edge.from)
      }
    }
    return sortIds(found)
  }

  /**
   * 沿给定 kind 的出边向下遍历，返回所有可达目标（不含自身）。
   * @param agent - 起点 agent id。
   * @param kind - 关系类型；默认 {@link SUB_RELATION}。
   * @returns 去重并按字符串升序排列的目标 id。
   */
  descendants(agent: AgentId, kind: string = SUB_RELATION): readonly AgentId[] {
    const found: AgentId[] = []
    const seen = new Set<AgentId>([agent])
    const pending: AgentId[] = [agent]
    while (pending.length > 0) {
      const current = pending.pop()!
      for (const edge of this.edges.values()) {
        if (edge.kind !== kind || edge.from !== current || seen.has(edge.to)) continue
        seen.add(edge.to)
        found.push(edge.to)
        pending.push(edge.to)
      }
    }
    return sortIds(found)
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

  interface Events {
    /** 一条关系建立后发出。 */
    'relation/related'(relation: Relation): void
    /** 一条关系被删除（显式或随 agent 销毁）后发出。 */
    'relation/unrelated'(relation: Relation): void
  }
}

export default RelationRegistry
