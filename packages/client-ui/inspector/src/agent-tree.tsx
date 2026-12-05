/**
 * Agent 树/DAG 视图：可展开/折叠的父子树，节点显示 name、preset、推导深度与截断的
 * childId，并列出结构异常（孤立/环/重复/深度不一致）。
 *
 * 组件只接收 `/api/subagents` 形状的扁平列表，内部用 `buildAgentTree()` 组装；
 * 不依赖 Inspector 的 store 或运行时，也不新增依赖。所有交互元素都是原生
 * button，键盘可用；窄屏时树容器横向滚动，行内文本省略号。
 *
 * @module @new-harness/client-ui-inspector/agent-tree
 */

import { useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { buildAgentTree } from './agent-tree.ts'
import type { AgentTreeIssue, AgentTreeInput, AgentTreeNode } from './agent-tree.ts'

/** AgentTree 组件属性。 */
export interface AgentTreeProps {
  /** `/api/subagents` 形状的扁平列表。 */
  readonly agents: readonly AgentTreeInput[]
  /** 当前选中节点；设置后行可点击选择。 */
  readonly selectedId?: string
  /** 选中回调；省略时行只展示不可选。 */
  readonly onSelect?: (childId: string) => void
  /** 空态文案；默认「没有活跃子代理」。 */
  readonly emptyLabel?: string
}

/** 行内文字样式。 */
const NAME_STYLE = {
  fontSize: 12,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
} as const

/**
 * 截断 childId：保留前 10 个字符。
 * @param childId - 完整 id。
 * @returns 展示文本。
 */
function shortId(childId: string): string {
  return childId.length <= 10 ? childId : `${childId.slice(0, 10)}…`
}

/**
 * 结构异常摘要；正常根节点的 orphan 提示不单独渲染，避免顶层子代理每次出现都像报错。
 * @param issues - 全部异常。
 * @returns 需要展示的异常。
 */
function visibleIssues(issues: readonly AgentTreeIssue[]): readonly AgentTreeIssue[] {
  const serious = issues.filter((issue) => issue.kind !== 'orphan')
  return serious.length > 0 ? issues : []
}

/**
 * 渲染一个树节点及其（展开时的）子树。
 * @param props - 节点、折叠集合、选中状态与回调。
 * @returns 树节点。
 */
function TreeItem({ node, level, collapsed, toggle, selectedId, onSelect }: {
  readonly node: AgentTreeNode
  readonly level: number
  readonly collapsed: ReadonlySet<string>
  readonly toggle: (childId: string) => void
  readonly selectedId: string | undefined
  readonly onSelect: ((childId: string) => void) | undefined
}): ReactElement {
  const hasChildren = node.children.length > 0
  const isCollapsed = collapsed.has(node.agent.childId)
  const expanded = hasChildren ? !isCollapsed : undefined
  const label = node.agent.name.trim() === '' ? node.agent.childId : node.agent.name
  const selected = selectedId === node.agent.childId
  return (
    <li role="treeitem" aria-level={level} aria-expanded={expanded} aria-selected={selected || undefined}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '4px 0',
          paddingLeft: 4 + node.depth * 14,
          minWidth: 0,
          borderBottom: '1px solid var(--line)',
        }}
      >
        {hasChildren ? (
          <button
            type="button"
            className="btn btn-sm"
            aria-label={`${isCollapsed ? '展开' : '折叠'} ${label}`}
            aria-expanded={!isCollapsed}
            onClick={() => toggle(node.agent.childId)}
            style={{ width: 20, padding: 0, flex: 'none' }}
          >
            {isCollapsed ? '▸' : '▾'}
          </button>
        ) : (
          <span aria-hidden="true" style={{ width: 20, flex: 'none' }}>·</span>
        )}
        {onSelect === undefined ? (
          <span style={{ ...NAME_STYLE, fontWeight: selected ? 600 : 400 }} title={label}>{label}</span>
        ) : (
          <button
            type="button"
            aria-label={`选择 ${label}`}
            aria-pressed={selected}
            onClick={() => onSelect(node.agent.childId)}
            style={{
              ...NAME_STYLE,
              background: 'none',
              border: 0,
              padding: 0,
              color: 'inherit',
              textAlign: 'left',
              cursor: 'pointer',
              fontWeight: selected ? 600 : 400,
            }}
            title={label}
          >
            {label}
          </button>
        )}
        <span className="chip" style={{ height: 16, flex: 'none' }}>{node.agent.preset ?? '默认'}</span>
        <span className="mono" style={{ fontSize: 10.5, opacity: 0.7, flex: 'none' }}>depth {node.depth}</span>
        <span
          className="mono"
          title={node.agent.childId}
          style={{ fontSize: 10, opacity: 0.55, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {shortId(node.agent.childId)}
        </span>
      </div>
      {hasChildren && !isCollapsed ? (
        <ul role="group" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {node.children.map((child) => (
            <TreeItem
              key={child.agent.childId}
              node={child}
              level={level + 1}
              collapsed={collapsed}
              toggle={toggle}
              selectedId={selectedId}
              onSelect={onSelect}
            />
          ))}
        </ul>
      ) : null}
    </li>
  )
}

/**
 * Agent 树视图。
 * @param props - 列表、选中状态与空态文案。
 * @returns 树或空态。
 */
export function AgentTree({ agents, selectedId, onSelect, emptyLabel = '没有活跃子代理' }: AgentTreeProps): ReactElement {
  const tree = useMemo(() => buildAgentTree(agents), [agents])
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const issues = visibleIssues(tree.issues)

  /**
   * 切换一个节点的折叠状态。
   * @param childId - 节点 id。
   */
  const toggle = (childId: string): void => {
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(childId)) next.delete(childId)
      else next.add(childId)
      return next
    })
  }

  if (tree.roots.length === 0) {
    return (
      <div className="inspector-empty" role="status">
        {emptyLabel}
      </div>
    )
  }

  return (
    <div style={{ display: 'grid', gap: 8, minWidth: 0 }}>
      <div style={{ overflowX: 'auto', minWidth: 0 }}>
        <ul role="tree" aria-label="Agent 树" style={{ listStyle: 'none', margin: 0, padding: 0, minWidth: 0 }}>
          {tree.roots.map((root) => (
            <TreeItem
              key={root.agent.childId}
              node={root}
              level={1}
              collapsed={collapsed}
              toggle={toggle}
              selectedId={selectedId}
              onSelect={onSelect}
            />
          ))}
        </ul>
      </div>
      {issues.length > 0 ? (
        <details>
          <summary className="form-hint" style={{ cursor: 'pointer' }}>结构提示（{issues.length}）</summary>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 11 }}>
            {issues.map((issue) => (
              <li key={`${issue.kind}-${issue.childId}-${issue.message}`} style={{ color: issue.kind === 'orphan' ? 'var(--text-3)' : 'var(--danger)' }}>
                {issue.childId}：{issue.message}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  )
}
