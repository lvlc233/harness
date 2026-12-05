/**
 * Agent 树/DAG 的纯逻辑：把 `/api/subagents` 的扁平列表按 parentId 组装成树。
 *
 * 输入形状是 `{ childId, parentId, name, depth, preset? }`。根是 parentId 不在列表
 * 里的节点（顶层子代理的父是主 agent，通常不在列表里）；兄弟按 name、childId 稳定
 * 排序。parentId 是权威：节点的实际深度由父链推导，声明的 depth 只用于根节点基准
 * 与异常报告——不一致时以 parentId 为准并记一条 issue，不静默改数据。
 *
 * 异常处理：
 * - 重复 childId：保留第一条，其余记为 duplicate issue；
 * - parentId 指向自身：断链成根，记 cycle issue；
 * - 父链成环：断开环里 childId 最小的一条边让它成为根，环上每个节点各记一条
 *   cycle issue，保证所有节点都出现在树里；
 * - 父节点不在列表：作为根保留，记 orphan issue；
 * - 声明 depth 与推导 depth 不同：用推导值，记 depth-mismatch issue。
 *
 * @module @new-harness/client-ui-inspector/agent-tree
 */

/** `/api/subagents` 的一行。 */
export interface AgentTreeInput {
  /** 子 agent 的会话/agent id。 */
  readonly childId: string
  /** 父 agent id。 */
  readonly parentId: string
  /** 显示名。 */
  readonly name: string
  /** 服务端声明的嵌套深度；根通常为 1（父是主 agent）。 */
  readonly depth: number
  /** 子 agent 使用的构成模式名。 */
  readonly preset?: string
}

/** 结构异常的类型。 */
export type AgentTreeIssueKind = 'orphan' | 'cycle' | 'self-parent' | 'duplicate' | 'depth-mismatch'

/** 一条结构异常；保留 childId 与可读说明。 */
export interface AgentTreeIssue {
  /** 异常类型。 */
  readonly kind: AgentTreeIssueKind
  /** 涉及的 childId；重复行也用它。 */
  readonly childId: string
  /** 人类可读说明。 */
  readonly message: string
}

/** 树里的一个节点。 */
export interface AgentTreeNode {
  /** 原始行（重复时是保留的第一条）。 */
  readonly agent: AgentTreeInput
  /** 由父链推导的深度；根用声明的 depth（非法时为 0）。 */
  readonly depth: number
  /** 排好序的子节点。 */
  readonly children: readonly AgentTreeNode[]
}

/** `buildAgentTree()` 的结果。 */
export interface AgentTree {
  /** 排好序的根。 */
  readonly roots: readonly AgentTreeNode[]
  /** 结构异常；按 childId、kind 排序。 */
  readonly issues: readonly AgentTreeIssue[]
}

/**
 * 比较两个兄弟节点：先 name 再 childId，码点序，保证稳定。
 * @param left - 左节点。
 * @param right - 右节点。
 * @returns 比较结果。
 */
function compareSiblings(left: AgentTreeInput, right: AgentTreeInput): number {
  if (left.name !== right.name) return left.name < right.name ? -1 : 1
  return left.childId < right.childId ? -1 : left.childId > right.childId ? 1 : 0
}

/**
 * 把一个声明 depth 规整成非负整数。
 * @param value - 原始值。
 * @returns 非负整数；非法时为 0。
 */
function baseDepth(value: number): number {
  return Number.isInteger(value) && value >= 0 ? value : 0
}

/**
 * 构建 Agent 树。
 * @param agents - `/api/subagents` 形状的扁平列表。
 * @returns 根、嵌套节点与结构异常。
 */
export function buildAgentTree(agents: readonly AgentTreeInput[]): AgentTree {
  const issues: AgentTreeIssue[] = []
  const byId = new Map<string, AgentTreeInput>()
  for (const agent of agents) {
    if (byId.has(agent.childId)) {
      issues.push({
        kind: 'duplicate',
        childId: agent.childId,
        message: `childId "${agent.childId}" 重复，保留第一条`,
      })
      continue
    }
    byId.set(agent.childId, agent)
  }

  // parentId 是权威：先决定每个节点挂到谁；缺父/自指先断成根。
  const parentOf = new Map<string, string | undefined>()
  for (const agent of byId.values()) {
    if (agent.parentId === agent.childId) {
      issues.push({
        kind: 'self-parent',
        childId: agent.childId,
        message: `节点 "${agent.childId}" 的 parentId 指向自身，按根处理`,
      })
      parentOf.set(agent.childId, undefined)
      continue
    }
    if (agent.parentId === '' || !byId.has(agent.parentId)) {
      issues.push({
        kind: 'orphan',
        childId: agent.childId,
        message: `父节点 "${agent.parentId || '(空)'}" 不在列表中，按根处理`,
      })
      parentOf.set(agent.childId, undefined)
      continue
    }
    parentOf.set(agent.childId, agent.parentId)
  }

  // 找环：沿 parent 链上溯，遇到本路径已见过的节点即环。
  const settled = new Set<string>()
  for (const start of byId.keys()) {
    if (settled.has(start)) continue
    const path: string[] = []
    const onPath = new Set<string>()
    let cursor: string | undefined = start
    while (cursor !== undefined && !settled.has(cursor)) {
      if (onPath.has(cursor)) {
        const cycle = path.slice(path.indexOf(cursor))
        for (const member of cycle) {
          settled.add(member)
          issues.push({
            kind: 'cycle',
            childId: member,
            message: `检测到环：${cycle.join(' → ')}；断开 "${[...cycle].sort()[0]}" 的父边按根处理`,
          })
        }
        parentOf.set([...cycle].sort()[0]!, undefined)
        break
      }
      onPath.add(cursor)
      path.push(cursor)
      cursor = parentOf.get(cursor)
    }
    for (const visited of path) settled.add(visited)
  }

  // 组装节点：根用声明 depth（顶层子代理的父不在列表里，声明通常是 1）。
  interface Mutable {
    readonly agent: AgentTreeInput
    readonly children: string[]
    depth: number
    readonly isRoot: boolean
  }
  const nodes = new Map<string, Mutable>()
  for (const agent of byId.values()) {
    nodes.set(agent.childId, {
      agent,
      children: [],
      depth: baseDepth(agent.depth),
      isRoot: parentOf.get(agent.childId) === undefined,
    })
  }
  const rootIds: string[] = []
  for (const [childId, node] of nodes) {
    const parent = parentOf.get(childId)
    if (parent === undefined) {
      rootIds.push(childId)
      continue
    }
    nodes.get(parent)?.children.push(childId)
  }

  /**
   * 递归收尾：排序兄弟、按父链推导深度并记录声明不一致。
   * @param childId - 节点 id。
   * @param depth - 推导深度。
   * @param seen - 防御性环检测。
   * @returns 冻结节点。
   */
  const finalize = (childId: string, depth: number, seen: Set<string>): AgentTreeNode => {
    const node = nodes.get(childId)!
    if (seen.has(childId)) {
      // 理论上前面的断环已消除所有环；这里只保证递归不会无限跑。
      return Object.freeze({ agent: node.agent, depth, children: Object.freeze([]) })
    }
    seen.add(childId)
    if (node.agent.depth !== depth) {
      issues.push({
        kind: 'depth-mismatch',
        childId,
        message: `声明 depth ${node.agent.depth} 与 parentId 推导的 ${depth} 不一致，按推导值显示`,
      })
    }
    const children = [...node.children]
      .map((id) => nodes.get(id)!)
      .sort((left, right) => compareSiblings(left.agent, right.agent))
      .map((child) => finalize(child.agent.childId, depth + 1, seen))
    seen.delete(childId)
    return Object.freeze({ agent: node.agent, depth, children: Object.freeze(children) })
  }

  const roots = rootIds
    .map((id) => nodes.get(id)!)
    .sort((left, right) => compareSiblings(left.agent, right.agent))
    .map((node) => finalize(node.agent.childId, baseDepth(node.agent.depth), new Set()))
  issues.sort((left, right) => {
    if (left.childId !== right.childId) return left.childId < right.childId ? -1 : 1
    return left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0
  })
  return Object.freeze({ roots: Object.freeze(roots), issues: Object.freeze(issues) })
}
