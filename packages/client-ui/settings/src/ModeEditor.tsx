/**
 * 构成模式的结构化编辑器：节点卡片 + 图预览 + 字段级错误。
 *
 * 纯展示组件：草稿与分析结果由父组件持有，所有编辑通过 `onChange` 交回；校验与
 * 保存由设置面板统一走 `/api/modes/validate` 与 `/api/modes`。所有控件都是原生
 * input/select/button，键盘可用；窄屏用可换行网格并允许图横向滚动。
 *
 * @module @new-harness/client-ui-settings/mode-editor
 */

import type { ReactElement } from 'react'
import {
  addNode,
  addRoute,
  formatToolsText,
  issuesFor,
  moveNode,
  parseToolsText,
  removeNode,
  removeRoute,
  setDescription,
  setModePrompt,
  setNodeKind,
  setNodeTools,
  updateNode,
  updateRoute,
} from '@new-harness/client-ui-core/mode-editor'
import type {
  ModeAnalysis,
  ModeDraft,
  ModeGraphEdge,
  ModeIssue,
  ModeNodeDraft,
  ModeNodeKind,
} from '@new-harness/client-ui-core/mode-editor'
import { MODE_NODE_KINDS } from '@new-harness/client-ui-core/mode-editor'

/** 编辑器属性。 */
export interface ModeEditorProps {
  /** 当前草稿。 */
  readonly draft: ModeDraft
  /** 当前分析；父组件负责在每次变更后重算。 */
  readonly analysis: ModeAnalysis
  /** 只读（内置模式）。 */
  readonly disabled?: boolean
  /** 草稿变更。 */
  readonly onChange: (draft: ModeDraft) => void
}

/** 输入框通用样式。 */
const INPUT_STYLE = {
  width: '100%',
  minWidth: 0,
  fontSize: 12,
  padding: '5px 8px',
  border: '1px solid var(--line)',
  borderRadius: 6,
  background: 'var(--bg-sunken, transparent)',
  color: 'inherit',
} as const

/** 小字提示样式。 */
const HINT_STYLE = { fontSize: 11, color: 'var(--text-3)', margin: '2px 0 0' } as const

/** 错误文字样式。 */
const ERROR_STYLE = { fontSize: 11.5, color: 'var(--danger)', margin: '3px 0 0' } as const

/**
 * 取节点字段错误。
 * @param analysis - 分析结果。
 * @param index - 节点下标。
 * @param field - 相对字段（可省略）。
 * @returns 该字段上的错误。
 */
function nodeIssues(analysis: ModeAnalysis, index: number, field?: string): readonly ModeIssue[] {
  const base = `nodes[${index}]`
  const issues = issuesFor(analysis, base)
  if (field === undefined) return issues
  return issues.filter((issue) => issue.field === `${base}.${field}` || issue.field.startsWith(`${base}.${field}.`))
}

/**
 * 渲染一条字段错误。
 * @param issues - 该字段的问题。
 * @returns 文本或 null。
 */
function IssueText({ issues }: { readonly issues: readonly ModeIssue[] }): ReactElement | null {
  const errors = issues.filter((issue) => issue.level === 'error')
  if (errors.length === 0) return null
  return <p role="alert" style={ERROR_STYLE}>{errors.map((issue) => issue.message).join('；')}</p>
}

/**
 * 图的布局常量。
 */
const GRAPH = {
  width: 640,
  nodeWidth: 208,
  nodeHeight: 44,
  gap: 26,
  top: 16,
  left: 16,
} as const

/**
 * 计算一个节点的纵向中心。
 * @param index - 节点下标。
 * @returns y 坐标。
 */
function nodeCenterY(index: number): number {
  return GRAPH.top + index * (GRAPH.nodeHeight + GRAPH.gap) + GRAPH.nodeHeight / 2
}

/**
 * 生成一条边的路径。
 * @param edge - 边。
 * @param sourceY - 源节点中心 y。
 * @param targetY - 目标节点中心 y。
 * @returns SVG path 的 `d`。
 */
function edgePath(edge: ModeGraphEdge, sourceY: number, targetY: number): string {
  const x = GRAPH.left + GRAPH.nodeWidth
  const lane = x + 40 + (edge.to === undefined ? 30 : 0)
  return `M ${x} ${sourceY} C ${lane} ${sourceY}, ${lane} ${targetY}, ${x} ${targetY}`
}

/**
 * 模式图预览：按数组顺序画节点，用边表示 next/fallthrough/routes。
 *
 * 不可达节点用虚线边框，坏边与回跳用红色虚线；图下面给出一段给读屏的文本摘要。
 * @param props - 草稿与分析。
 * @returns 图与摘要。
 */
export function ModeGraph({ draft, analysis }: {
  readonly draft: ModeDraft
  readonly analysis: ModeAnalysis
}): ReactElement {
  const height = Math.max(200, GRAPH.top * 2 + draft.nodes.length * (GRAPH.nodeHeight + GRAPH.gap))
  const unreachable = draft.nodes.filter((_node, index) => analysis.reachable[index] !== true)
  const badEdges = analysis.edges.filter((edge) => edge.problem !== undefined)
  return (
    <div style={{ overflowX: 'auto', width: '100%' }}>
      <svg
        role="img"
        aria-label="模式节点图"
        viewBox={`0 0 ${GRAPH.width} ${height}`}
        style={{ width: '100%', minWidth: 420, maxWidth: 720, height: 'auto', display: 'block' }}
      >
        <defs>
          <marker id="mode-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--text-3)" />
          </marker>
          <marker id="mode-arrow-bad" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--danger)" />
          </marker>
        </defs>
        {analysis.edges.map((edge, index) => {
          const sourceY = nodeCenterY(edge.from)
          const targetY = edge.to === undefined ? sourceY : nodeCenterY(edge.to)
          const bad = edge.problem !== undefined
          const isRoute = edge.kind === 'route'
          return (
            <g key={`${edge.from}-${edge.label}-${index}`}>
              <path
                d={edgePath(edge, sourceY, targetY)}
                fill="none"
                stroke={bad ? 'var(--danger)' : 'var(--text-3)'}
                strokeWidth={bad ? 2 : 1.2}
                strokeDasharray={isRoute || edge.to === undefined ? '5 4' : undefined}
                markerEnd={bad ? 'url(#mode-arrow-bad)' : 'url(#mode-arrow)'}
              />
              <text
                x={GRAPH.left + GRAPH.nodeWidth + 8}
                y={(sourceY + targetY) / 2 - 2}
                style={{ fontSize: 10, fill: bad ? 'var(--danger)' : 'var(--text-3)' }}
              >
                {edge.label}
                {edge.problem === undefined ? '' : ` (${edge.problem})`}
              </text>
            </g>
          )
        })}
        {draft.nodes.map((node, index) => {
          const bad = nodeIssues(analysis, index).some((issue) => issue.level === 'error')
          const unreachableNode = analysis.reachable[index] !== true
          return (
            <g key={`${node.id}-${index}`}>
              <rect
                x={GRAPH.left}
                y={GRAPH.top + index * (GRAPH.nodeHeight + GRAPH.gap)}
                width={GRAPH.nodeWidth}
                height={GRAPH.nodeHeight}
                rx={8}
                fill="var(--bg-sunken, transparent)"
                stroke={bad ? 'var(--danger)' : unreachableNode ? 'var(--text-3)' : 'var(--line)'}
                strokeWidth={bad ? 2 : 1.2}
                strokeDasharray={unreachableNode ? '4 3' : undefined}
              />
              <text
                x={GRAPH.left + 10}
                y={GRAPH.top + index * (GRAPH.nodeHeight + GRAPH.gap) + 17}
                style={{ fontSize: 11, fill: 'var(--text-1)' }}
              >
                #{index + 1} {node.id.trim() === '' ? '(未命名)' : node.id.trim()}
              </text>
              <text
                x={GRAPH.left + 10}
                y={GRAPH.top + index * (GRAPH.nodeHeight + GRAPH.gap) + 33}
                style={{ fontSize: 10, fill: 'var(--text-3)' }}
              >
                {node.kind}
                {unreachableNode ? ' · 不可达' : ''}
                {bad ? ' · 有错误' : ''}
              </text>
            </g>
          )
        })}
      </svg>
      <p style={HINT_STYLE}>
        顺序：{draft.nodes.length === 0
          ? '（无骨架，按单 react 运行）'
          : draft.nodes.map((node, index) => `${index + 1}.${node.id.trim() === '' ? '?' : node.id.trim()}(${node.kind})`).join(' → ')}
        ；{analysis.edges.length} 条边
        {unreachable.length === 0 ? '' : `；不可达：${unreachable.map((node) => node.id.trim() || '?').join('、')}`}
        {badEdges.length === 0 ? '' : `；坏边：${badEdges.length}`}
      </p>
    </div>
  )
}

/**
 * 一个节点的编辑卡片。
 * @param props - 节点、下标、分析与变更回调。
 * @returns 卡片。
 */
function NodeCard({ node, index, analysis, disabled, onChange }: {
  readonly node: ModeNodeDraft
  readonly index: number
  readonly analysis: ModeAnalysis
  readonly disabled: boolean
  readonly onChange: (index: number, patch: Partial<ModeNodeDraft>) => void
}): ReactElement {
  const idError = nodeIssues(analysis, index, 'id')
  const kindLabel = `节点 ${index + 1}（${node.id.trim() === '' ? '未命名' : node.id.trim()}）`
  return (
    <section
      aria-label={kindLabel}
      style={{
        border: '1px solid var(--line)',
        borderRadius: 8,
        padding: 10,
        display: 'grid',
        gap: 8,
        minWidth: 0,
      }}
    >
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <strong style={{ fontSize: 12 }}>#{index + 1}</strong>
        <input
          aria-label={`${kindLabel} id`}
          value={node.id}
          disabled={disabled}
          onChange={(event) => onChange(index, { id: event.target.value })}
          style={{ ...INPUT_STYLE, width: 130 }}
        />
        <select
          aria-label={`${kindLabel} 类型`}
          value={node.kind}
          disabled={disabled}
          onChange={(event) => onChange(index, { _kind: event.target.value } as never)}
          style={{ ...INPUT_STYLE, width: 96 }}
        >
          {MODE_NODE_KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
        </select>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn btn-sm" aria-label={`上移${kindLabel}`} disabled={disabled || index === 0} onClick={() => onChange(index, { _move: -1 } as never)}>↑</button>
        <button type="button" className="btn btn-sm" aria-label={`下移${kindLabel}`} disabled={disabled} onClick={() => onChange(index, { _move: 1 } as never)}>↓</button>
        <button type="button" className="btn btn-sm btn-danger" aria-label={`删除${kindLabel}`} disabled={disabled} onClick={() => onChange(index, { _delete: true } as never)}>✕</button>
      </div>
      <IssueText issues={idError} />
      {node.kind === 'think' || node.kind === 'gate' ? (
        <div>
          <label style={{ fontSize: 11.5 }}>
            {node.kind === 'gate' ? '决策提示词' : '节点提示词'}
            <textarea
              aria-label={`${kindLabel} prompt`}
              value={node.prompt}
              disabled={disabled}
              onChange={(event) => onChange(index, { prompt: event.target.value })}
              rows={3}
              style={{ ...INPUT_STYLE, fontFamily: 'var(--mono, ui-monospace, monospace)', marginTop: 4 }}
            />
          </label>
          <IssueText issues={nodeIssues(analysis, index, 'prompt')} />
        </div>
      ) : null}
      {node.kind === 'gate' ? (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11.5 }}>路由（模型输出 → 节点）</span>
            <button type="button" className="btn btn-sm" disabled={disabled} aria-label={`给${kindLabel}添加路由`} onClick={() => onChange(index, { _addRoute: true } as never)}>＋ 路由</button>
          </div>
          {node.routes.map((route, routeIndex) => (
            <div key={routeIndex} style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
              <input
                aria-label={`${kindLabel} 路由 ${routeIndex + 1} 决策`}
                placeholder="决策，例如 act"
                value={route.decision}
                disabled={disabled}
                onChange={(event) => onChange(index, { _route: { routeIndex, patch: { decision: event.target.value } } } as never)}
                style={{ ...INPUT_STYLE, flex: '1 1 120px' }}
              />
              <input
                aria-label={`${kindLabel} 路由 ${routeIndex + 1} 目标`}
                placeholder="目标节点 id"
                list="mode-node-ids"
                value={route.target}
                disabled={disabled}
                onChange={(event) => onChange(index, { _route: { routeIndex, patch: { target: event.target.value } } } as never)}
                style={{ ...INPUT_STYLE, flex: '1 1 120px' }}
              />
              <button type="button" className="btn btn-sm btn-danger" disabled={disabled} aria-label={`删除${kindLabel} 路由 ${routeIndex + 1}`} onClick={() => onChange(index, { _removeRoute: routeIndex } as never)}>✕</button>
            </div>
          ))}
          <IssueText issues={nodeIssues(analysis, index, 'routes')} />
        </div>
      ) : null}
      {node.kind !== 'stop' ? (
        <div style={{ display: 'grid', gap: 6, gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
          <label style={{ fontSize: 11.5 }}>provider
            <input aria-label={`${kindLabel} provider`} value={node.provider} disabled={disabled} onChange={(event) => onChange(index, { provider: event.target.value })} style={INPUT_STYLE} />
          </label>
          <label style={{ fontSize: 11.5 }}>model
            <input aria-label={`${kindLabel} model`} value={node.model} disabled={disabled} onChange={(event) => onChange(index, { model: event.target.value })} style={INPUT_STYLE} />
          </label>
          <label style={{ fontSize: 11.5 }}>next
            <input aria-label={`${kindLabel} next`} value={node.next} list="mode-node-ids" placeholder="空 = 下一个" disabled={disabled} onChange={(event) => onChange(index, { next: event.target.value })} style={INPUT_STYLE} />
          </label>
          <label style={{ fontSize: 11.5 }}>maxSteps
            <input aria-label={`${kindLabel} maxSteps`} value={node.maxSteps} inputMode="numeric" disabled={disabled} onChange={(event) => onChange(index, { maxSteps: event.target.value })} style={INPUT_STYLE} />
          </label>
          <label style={{ fontSize: 11.5 }}>tools.allow（逗号分隔）
            <input aria-label={`${kindLabel} tools allow`} value={formatToolsText(node.toolsAllow)} disabled={disabled} onChange={(event) => onChange(index, { _allowText: event.target.value } as never)} style={INPUT_STYLE} />
          </label>
          <label style={{ fontSize: 11.5 }}>tools.deny（逗号分隔）
            <input aria-label={`${kindLabel} tools deny`} value={formatToolsText(node.toolsDeny)} disabled={disabled} onChange={(event) => onChange(index, { _denyText: event.target.value } as never)} style={INPUT_STYLE} />
          </label>
        </div>
      ) : null}
    </section>
  )
}

/**
 * 结构化模式编辑器。
 * @param props - 草稿、分析、只读与变更回调。
 * @returns 编辑器。
 */
export function ModeEditor({ draft, analysis, disabled = false, onChange }: ModeEditorProps): ReactElement {
  /**
   * 处理节点卡片回传的复合动作。
   * @param index - 节点下标。
   * @param patch - 普通字段或动作标记。
   */
  const handleNode = (index: number, patch: Partial<ModeNodeDraft>): void => {
    if ('_move' in patch) {
      onChange(moveNode(draft, index, (patch as never as { _move: -1 | 1 })._move))
      return
    }
    if ('_delete' in patch) {
      onChange(removeNode(draft, index))
      return
    }
    if ('_addRoute' in patch) {
      onChange(addRoute(draft, index))
      return
    }
    if ('_removeRoute' in patch) {
      onChange(removeRoute(draft, index, (patch as never as { _removeRoute: number })._removeRoute))
      return
    }
    if ('_route' in patch) {
      const action = (patch as never as { _route: { routeIndex: number; patch: Partial<{ decision: string; target: string }> } })._route
      onChange(updateRoute(draft, index, action.routeIndex, action.patch))
      return
    }
    if ('_kind' in patch) {
      onChange(setNodeKind(draft, index, (patch as never as { _kind: ModeNodeKind })._kind))
      return
    }
    if ('_allowText' in patch) {
      onChange(setNodeTools(draft, index, 'allow', parseToolsText((patch as never as { _allowText: string })._allowText)))
      return
    }
    if ('_denyText' in patch) {
      onChange(setNodeTools(draft, index, 'deny', parseToolsText((patch as never as { _denyText: string })._denyText)))
      return
    }
    onChange(updateNode(draft, index, patch))
  }

  return (
    <div style={{ display: 'grid', gap: 12, minWidth: 0 }}>
      <div style={{ display: 'grid', gap: 8 }}>
        <label style={{ fontSize: 11.5 }}>模式说明
          <input
            aria-label="模式说明"
            value={draft.description}
            disabled={disabled}
            onChange={(event) => onChange(setDescription(draft, event.target.value))}
            style={{ ...INPUT_STYLE, marginTop: 4 }}
          />
        </label>
        <label style={{ fontSize: 11.5 }}>系统提示词（正文）
          <textarea
            aria-label="模式正文（system prompt）"
            value={draft.prompt}
            disabled={disabled}
            onChange={(event) => onChange(setModePrompt(draft, event.target.value))}
            rows={4}
            style={{ ...INPUT_STYLE, fontFamily: 'var(--mono, ui-monospace, monospace)', marginTop: 4 }}
          />
        </label>
        <IssueText issues={issuesFor(analysis, 'prompt')} />
      </div>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11.5, alignSelf: 'center' }}>添加节点：</span>
        {MODE_NODE_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            className="btn btn-sm"
            disabled={disabled}
            aria-label={`添加 ${kind} 节点`}
            onClick={() => onChange(addNode(draft, kind))}
          >
            ＋ {kind}
          </button>
        ))}
      </div>

      <datalist id="mode-node-ids">
        {draft.nodes.map((entry, index) => entry.id.trim() === '' ? null : <option key={`${entry.id}-${index}`} value={entry.id} />)}
      </datalist>

      {draft.nodes.length === 0 ? (
        <p className="form-hint">没有骨架节点：保存后运行时按单个 react 节点处理。</p>
      ) : null}

      {draft.nodes.map((node, index) => (
        <NodeCard
          key={`${index}-${node.id}`}
          node={node}
          index={index}
          analysis={analysis}
          disabled={disabled}
          onChange={handleNode}
        />
      ))}

      <div>
        <h4 style={{ fontSize: 12, margin: '0 0 6px' }}>图预览</h4>
        <ModeGraph draft={draft} analysis={analysis} />
      </div>

      {analysis.issues.length > 0 ? (
        <div role="alert" aria-label="模式校验问题" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 10 }}>
          <strong style={{ fontSize: 12 }}>校验问题</strong>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 11.5 }}>
            {analysis.issues.map((issue) => (
              <li key={`${issue.field}-${issue.message}`} style={{ color: issue.level === 'error' ? 'var(--danger)' : 'var(--text-3)' }}>
                {issue.field}：{issue.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}
