/**
 * 模式契约编辑器：能力需求、组织方式、planning 策略与正文提示词。
 *
 * 纯展示组件：草稿与问题由父组件持有，所有编辑通过 `onChange` 交回；校验与保存
 * 由设置面板统一走本地面板状态机与 `/api/modes/validate`、`/api/modes`。
 *
 * 只编辑能力推进的语义：具体模型与工具属于绑定层，执行结构不在这里描述。
 *
 * @module @new-harness/client-ui-settings/mode-editor
 */

import type { ReactElement } from 'react'
import {
  addPhase,
  removePhase,
  setCapabilityDemand,
  setModeDescription,
  setModeId,
  setModePlanning,
  setModePrompt,
  setOrganizationKind,
  updatePhaseId,
  updatePhaseOrganization,
} from '@new-harness/client-ui-core/mode-draft'
import type {
  ModeCapabilityDemand,
  ModeDraft,
  ModeOrganizationDraft,
} from '@new-harness/client-ui-core/mode-draft'
import { MODE_CAPABILITY_IDS } from '@new-harness/client-ui-core/types'
import type { ModeCapabilityId, ModeIssue } from '@new-harness/client-ui-core/types'

/** 编辑器属性。 */
export interface ModeEditorProps {
  /** 当前草稿。 */
  readonly draft: ModeDraft
  /** 当前本地/服务端校验问题。 */
  readonly issues: readonly ModeIssue[]
  /** 只读（内置模式或请求进行中）。 */
  readonly disabled?: boolean
  /** 是否允许改 id；已存在的模式 id 与文件名绑定，不能改。 */
  readonly idEditable?: boolean
  /** 新建/副本的 id 是否与现有模式重复；重复时提示会覆盖同名文件。 */
  readonly idDuplicate?: boolean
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

/** 字段标签样式。 */
const LABEL_STYLE = { fontSize: 11.5, display: 'grid', gap: 4 } as const

/** 说明文字样式。 */
const HINT_STYLE = { fontSize: 10.5, color: 'var(--text-3)', margin: 0, lineHeight: 1.5 } as const

/** 能力类型的中文名与一句话说明。 */
const CAPABILITY_TEXT: Record<ModeCapabilityId, { label: string; hint: string }> = {
  model: { label: '模型', hint: '产生推理的能力；所有组织方式都要求。' },
  tools: { label: '工具', hint: '工具循环需要的工具槽位；单次推理不声明工具面。' },
  approval: { label: '审批', hint: '需要审批器决定工具调用是否放行。' },
  sandbox: { label: '隔离', hint: '命令与文件操作需要隔离执行环境。' },
  memory: { label: '记忆', hint: '跨轮次保存与读取记忆。' },
  skills: { label: '技能', hint: '按需加载技能说明。' },
  mcp: { label: 'MCP', hint: '接入 MCP 服务器提供的工具。' },
  attachments: { label: '附件', hint: '读取消息里的图片与文件附件。' },
}

/** 能力需求的中文名。 */
const DEMAND_TEXT: Record<ModeCapabilityDemand, string> = {
  absent: '未声明',
  optional: '可选',
  required: '必需',
}

/** 组织方式的中文名。 */
const ORGANIZATION_TEXT: Record<ModeOrganizationDraft['kind'], string> = {
  single: '单次推理',
  'tool-loop': '工具循环',
  sequence: '顺序',
}

/**
 * 渲染一条字段问题。
 * @param issues - 当前问题。
 * @returns 问题列表或 null。
 */
function IssueList({ issues }: { readonly issues: readonly ModeIssue[] }): ReactElement | null {
  if (issues.length === 0) return null
  return (
    <div
      role="alert"
      aria-label="模式校验问题"
      style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 10 }}
    >
      <strong style={{ fontSize: 12 }}>校验问题</strong>
      <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 11.5, color: 'var(--danger)' }}>
        {issues.map((issue, index) => (
          <li key={`${issue.field}-${issue.message}-${index}`}>
            {issue.field === '' ? issue.message : `${issue.field}：${issue.message}`}
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * 模式契约编辑器。
 * @param props - 草稿、问题、只读与变更回调。
 * @returns 编辑器。
 */
export function ModeEditor({ draft, issues, disabled = false, idEditable = false, idDuplicate = false, onChange }: ModeEditorProps): ReactElement {
  const organization = draft.organization
  return (
    <div style={{ display: 'grid', gap: 14, minWidth: 0 }}>
      <div style={{ display: 'grid', gap: 10 }}>
        <label style={LABEL_STYLE}>
          模式 id（小写 kebab-case，也是文件名）
          <input
            aria-label="模式 id"
            value={draft.id}
            disabled={disabled || !idEditable}
            aria-invalid={idDuplicate || undefined}
            onChange={(event) => onChange(setModeId(draft, event.target.value.trim()))}
            style={INPUT_STYLE}
          />
          {!idEditable && <p style={HINT_STYLE}>已存在的模式 id 与文件名绑定；改名请另存副本。</p>}
          {idEditable && idDuplicate && (
            <p style={{ ...HINT_STYLE, color: 'var(--warning)' }}>
              这个 id 已有同名模式；保存会覆盖它的文件，内置模式会被覆盖成自定义模式。
            </p>
          )}
        </label>
        <label style={LABEL_STYLE}>
          说明
          <input
            aria-label="模式说明"
            value={draft.description}
            disabled={disabled}
            onChange={(event) => onChange(setModeDescription(draft, event.target.value))}
            style={INPUT_STYLE}
          />
        </label>
        <label style={LABEL_STYLE}>
          提示词（正文，追加到系统提示词）
          <textarea
            aria-label="模式提示词"
            value={draft.prompt}
            disabled={disabled}
            onChange={(event) => onChange(setModePrompt(draft, event.target.value))}
            rows={5}
            style={{ ...INPUT_STYLE, fontFamily: 'var(--mono, ui-monospace, monospace)' }}
          />
        </label>
      </div>

      <section style={{ display: 'grid', gap: 8 }}>
        <h4 style={{ fontSize: 12, margin: 0 }}>需要哪些能力类型</h4>
        <p style={HINT_STYLE}>
          “未声明”表示该模式不接受这类能力；“可选”表示可以缺席；“必需”表示运行时没有它就不能跑。
        </p>
        <div style={{ display: 'grid', gap: 6 }}>
          {MODE_CAPABILITY_IDS.map((capability) => (
            <label
              key={capability}
              className="mode-cap-row"
            >
              <span style={{ display: 'grid', gap: 1 }}>
                <b style={{ fontSize: 11.5 }}>{CAPABILITY_TEXT[capability].label}</b>
                <span style={{ fontSize: 10, color: 'var(--text-3)' }}>{CAPABILITY_TEXT[capability].hint}</span>
              </span>
              <span className="mono" style={{ fontSize: 10, color: 'var(--text-3)' }}>{capability}</span>
              <select
                className="select"
                aria-label={`${CAPABILITY_TEXT[capability].label}能力需求`}
                value={draft.capabilities[capability]}
                disabled={disabled}
                onChange={(event) =>
                  onChange(setCapabilityDemand(draft, capability, event.target.value as ModeCapabilityDemand))}
              >
                {(Object.keys(DEMAND_TEXT) as ModeCapabilityDemand[]).map((demand) => (
                  <option key={demand} value={demand}>{DEMAND_TEXT[demand]}</option>
                ))}
              </select>
            </label>
          ))}
        </div>
      </section>

      <section style={{ display: 'grid', gap: 8 }}>
        <h4 style={{ fontSize: 12, margin: 0 }}>组织方式</h4>
        <label style={LABEL_STYLE}>
          能力按什么方式推进
          <select
            className="select"
            aria-label="组织方式"
            value={organization.kind}
            disabled={disabled}
            onChange={(event) =>
              onChange(setOrganizationKind(draft, event.target.value as ModeOrganizationDraft['kind']))}
            style={{ maxWidth: 220 }}
          >
            {(Object.keys(ORGANIZATION_TEXT) as ModeOrganizationDraft['kind'][]).map((kind) => (
              <option key={kind} value={kind}>{ORGANIZATION_TEXT[kind]}</option>
            ))}
          </select>
        </label>
        <p style={HINT_STYLE}>
          单次推理是一次模型调用；工具循环在模型请求工具时继续推进；顺序按阶段依次组织。
        </p>

        {organization.kind === 'sequence' && (
          <div style={{ display: 'grid', gap: 7 }}>
            <div className="form-hint">阶段按列表顺序执行；每个阶段只能是单次推理或工具循环。</div>
            {organization.phases.map((phase, index) => (
              <div
                key={`${index}-${phase.id}`}
                className="mode-phase-row"
              >
                <input
                  aria-label={`阶段 ${index + 1} id`}
                  value={phase.id}
                  disabled={disabled}
                  onChange={(event) => onChange(updatePhaseId(draft, index, event.target.value.trim()))}
                  style={INPUT_STYLE}
                />
                <select
                  className="select"
                  aria-label={`阶段 ${index + 1} 组织方式`}
                  value={phase.organization}
                  disabled={disabled}
                  onChange={(event) =>
                    onChange(updatePhaseOrganization(draft, index, event.target.value as 'single' | 'tool-loop'))}
                >
                  <option value="single">单次推理</option>
                  <option value="tool-loop">工具循环</option>
                </select>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label={`删除阶段 ${index + 1}`}
                  disabled={disabled}
                  onClick={() => onChange(removePhase(draft, index))}
                >
                  删除
                </button>
              </div>
            ))}
            <div>
              <button
                type="button"
                className="btn btn-sm"
                disabled={disabled}
                onClick={() => onChange(addPhase(draft))}
              >
                ＋ 添加阶段
              </button>
            </div>
          </div>
        )}
      </section>

      <section style={{ display: 'grid', gap: 6 }}>
        <h4 style={{ fontSize: 12, margin: 0 }}>默认策略</h4>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 11.5 }}>
          <input
            type="checkbox"
            aria-label="默认进入计划"
            checked={draft.planning}
            disabled={disabled}
            onChange={(event) => onChange(setModePlanning(draft, event.target.checked))}
          />
          新会话默认进入计划（planning 是策略，不是组织方式）
        </label>
      </section>

      <IssueList issues={issues} />
    </div>
  )
}
