/**
 * 会话预算面板：展示预算/已用/剩余，并提供设置/修改/清除。
 *
 * 纯展示组件：视图、加载/保存状态与错误都由父容器（`BudgetSection`）持有，所有
 * 请求回调也由父容器注入。数字统一走 `@new-harness/client-ui-core/format` 的
 * `formatTokens()`；表单校验用 `parseBudgetDraft()`，失败只显示字段错误、不回调。
 *
 * @module @new-harness/client-ui-settings/budget-panel
 */

import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { formatTokens } from '@new-harness/client-ui-core/format'
import type {
  SessionBudgetStatus,
  SessionBudgetView,
} from '@new-harness/client-ui-core/harness-runtime'
import { draftFromView, parseBudgetDraft, summarizeBudget } from './budget-view.ts'
import type { BudgetDraft, BudgetField } from './budget-view.ts'

/** 预算面板属性。 */
export interface BudgetPanelProps {
  /** 当前视图；`null` 表示还没读到。 */
  readonly view: SessionBudgetView | null
  /** 首次读取中。 */
  readonly loading: boolean
  /** 保存/清除进行中。 */
  readonly busy: boolean
  /** 最近一次请求错误；非空时就地展示。 */
  readonly error?: string
  /** 保存预算；参数已通过本地校验。 */
  readonly onSave: (budget: SessionBudgetStatus) => void
  /** 清除预算。 */
  readonly onClear: () => void
  /** 重新读取；省略时不显示刷新按钮。 */
  readonly onReload?: () => void
}

/** 输入框样式。 */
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

/** 标签样式。 */
const LABEL_STYLE = { fontSize: 11.5, display: 'grid', gap: 4 } as const

/** 错误文字样式。 */
const ERROR_STYLE = { fontSize: 11.5, color: 'var(--danger)', margin: '3px 0 0' } as const

/** 摘要键值样式。 */
const KV_STYLE = { display: 'grid', gap: 6, gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))' } as const

/**
 * 渲染一个键值块。
 * @param props - 标签与值。
 * @returns 块。
 */
function Stat({ label, value }: { readonly label: string; readonly value: string }): ReactElement {
  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '7px 9px', minWidth: 0 }}>
      <div style={{ fontSize: 10.5, color: 'var(--text-3)' }}>{label}</div>
      <div className="mono" style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{value}</div>
    </div>
  )
}

/**
 * 会话预算面板。
 * @param props - 视图、状态与回调。
 * @returns 面板。
 */
export function BudgetPanel({
  view,
  loading,
  busy,
  error,
  onSave,
  onClear,
  onReload,
}: BudgetPanelProps): ReactElement {
  const [draft, setDraft] = useState<BudgetDraft>(() => draftFromView(view))
  const [fieldError, setFieldError] = useState<{ readonly field: BudgetField; readonly message: string } | undefined>(undefined)
  const summary = summarizeBudget(view)

  useEffect(() => {
    setDraft(draftFromView(view))
    setFieldError(undefined)
  }, [view])

  /**
   * 更新一个输入框。
   * @param field - 字段。
   * @param value - 新值。
   */
  const change = (field: BudgetField, value: string): void => {
    setDraft((current) => ({ ...current, [field]: value }))
    setFieldError(undefined)
  }

  /**
   * 提交表单：本地校验通过才交给父容器发请求。
   */
  const submit = (): void => {
    const parsed = parseBudgetDraft(draft)
    if (parsed.budget === undefined) {
      setFieldError({ field: parsed.field ?? 'total', message: parsed.error ?? '预算格式不正确' })
      return
    }
    setFieldError(undefined)
    onSave(parsed.budget)
  }

  const fieldErrorFor = (field: BudgetField): string | undefined =>
    fieldError?.field === field ? fieldError.message : undefined

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3>会话预算</h3>
        <p className="form-hint">
          预算按会话累计：每次模型调用报告的 usage 都计入，超过任一上限后下一轮会被拒绝。只影响当前活动会话。
        </p>

        {loading ? (
          <p aria-live="polite" className="form-hint">读取预算中…</p>
        ) : summary.hasBudget ? (
          <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
            <div style={KV_STYLE}>
              <Stat label="总预算 (maxTotalTokens)" value={formatTokens(summary.maxTotal ?? 0)} />
              <Stat label="输入上限 (maxInputTokens)" value={summary.maxInput === undefined ? '—' : formatTokens(summary.maxInput)} />
              <Stat label="输出上限 (maxOutputTokens)" value={summary.maxOutput === undefined ? '—' : formatTokens(summary.maxOutput)} />
            </div>
            <div style={KV_STYLE}>
              <Stat label="已用输入" value={formatTokens(summary.usedInput)} />
              <Stat label="已用输出" value={formatTokens(summary.usedOutput)} />
              <Stat label="已用总量" value={formatTokens(summary.usedTotal)} />
              <Stat
                label={summary.remaining !== undefined && summary.remaining < 0 ? '已超出' : '剩余'}
                value={formatTokens(Math.abs(summary.remaining ?? 0))}
              />
            </div>
            {summary.overLimit ? (
              <p role="alert" style={{ margin: 0, fontSize: 12, color: 'var(--danger)' }}>
                已超预算，下一轮会被拒绝（{summary.overReasons.join('，')}）。
              </p>
            ) : (
              <p className="form-hint" aria-live="polite">
                剩余 {formatTokens(Math.max(0, summary.remaining ?? 0))} token；下一轮仍会正常执行。
              </p>
            )}
          </div>
        ) : (
          <div style={{ marginTop: 10 }}>
            <span className="chip">未设置</span>
            <p className="form-hint" style={{ marginTop: 6 }}>
              当前会话没有 token 预算；未设置时行为不变（不限制轮次）。
            </p>
          </div>
        )}

        {error !== undefined && (
          <p role="alert" style={{ color: 'var(--danger)', fontSize: 12, marginTop: 8 }}>{error}</p>
        )}
      </section>

      <section className="settings-card">
        <h3>{summary.hasBudget ? '修改预算' : '设置预算'}</h3>
        <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))' }}>
          <label style={LABEL_STYLE}>maxTotalTokens（必填）
            <input
              aria-label="maxTotalTokens"
              inputMode="numeric"
              placeholder="例如 100000"
              value={draft.total}
              disabled={busy}
              aria-invalid={fieldErrorFor('total') !== undefined}
              onChange={(event) => change('total', event.target.value)}
              style={INPUT_STYLE}
            />
            {fieldErrorFor('total') !== undefined && <span role="alert" style={ERROR_STYLE}>{fieldErrorFor('total')}</span>}
          </label>
          <label style={LABEL_STYLE}>maxInputTokens（可选）
            <input
              aria-label="maxInputTokens"
              inputMode="numeric"
              placeholder="留空表示不单独限制"
              value={draft.input}
              disabled={busy}
              aria-invalid={fieldErrorFor('input') !== undefined}
              onChange={(event) => change('input', event.target.value)}
              style={INPUT_STYLE}
            />
            {fieldErrorFor('input') !== undefined && <span role="alert" style={ERROR_STYLE}>{fieldErrorFor('input')}</span>}
          </label>
          <label style={LABEL_STYLE}>maxOutputTokens（可选）
            <input
              aria-label="maxOutputTokens"
              inputMode="numeric"
              placeholder="留空表示不单独限制"
              value={draft.output}
              disabled={busy}
              aria-invalid={fieldErrorFor('output') !== undefined}
              onChange={(event) => change('output', event.target.value)}
              style={INPUT_STYLE}
            />
            {fieldErrorFor('output') !== undefined && <span role="alert" style={ERROR_STYLE}>{fieldErrorFor('output')}</span>}
          </label>
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={submit}>
            保存预算
          </button>
          <button type="button" className="btn" disabled={busy || !summary.hasBudget} onClick={onClear}>
            清除预算
          </button>
          {onReload !== undefined && (
            <button type="button" className="btn" disabled={busy} onClick={onReload}>
              刷新
            </button>
          )}
        </div>
      </section>
    </div>
  )
}
