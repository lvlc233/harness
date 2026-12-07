import { useEffect, useMemo, useState } from 'react'
import {
  readSessionBudget,
  readUsage,
  request,
  writeSessionBudget,
  type SessionBudgetView,
  type UsagePayload,
} from '@new-harness/client-ui-core/harness-runtime'
import type { SessionBudgetStatus } from '@new-harness/client-ui-core/harness-runtime'
import { formatTokens, money } from '@new-harness/client-ui-core/format'
import type { SurfaceRenderProps } from '../../runtime/surfaces'
import {
  Action,
  Chip,
  Empty,
  Failure,
  Loading,
  Meter,
  ReadOnly,
  Section,
  SessionScopeNote,
  errorText,
  useAsync,
  type HostStatusPayload,
} from './shared'

/** 一次读取的组合结果：用量必读，预算与上下文尽力读。 */
interface UsageData {
  readonly usage: UsagePayload
  readonly budget?: SessionBudgetView
  readonly budgetError?: string
  readonly status?: HostStatusPayload
  readonly statusError?: string
}

/** 预算输入框的一次解析结果。 */
type ParsedLimit = { readonly value?: number; readonly error?: string }

/**
 * 解析一个 token 上限输入。
 * @param raw - 输入框原文。
 * @param required - 是否必填（`maxTotalTokens` 必填）。
 * @returns 数值或字段错误；空的可选项返回 undefined。
 */
function parseLimit(raw: string, required: boolean): ParsedLimit {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return required ? { error: '必填' } : {}
  }
  if (!/^\d+$/.test(trimmed)) return { error: '必须是正整数' }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value <= 0) return { error: '必须是正整数' }
  return { value }
}

/** 把上限输入框的初值写成字符串；没有该字段时为空串。 */
function limitText(value: number | undefined): string {
  return value === undefined ? '' : String(value)
}

/**
 * 用量表面：当前会话的 token、成本与上下文压力，以及会话预算的读写。
 *
 * 成本只在服务端给出 `total` 时显示具体金额；没有价格表的调用计入
 * `unknownCalls`，这里如实显示「未知」，不按猜测的单价折算。
 */
export function UsageSurface(_props: SurfaceRenderProps) {
  const state = useAsync<UsageData>(async (signal) => {
    const usage = await readUsage(signal)
    let budget: SessionBudgetView | undefined
    let budgetError: string | undefined
    try {
      budget = await readSessionBudget(signal)
    } catch (error) {
      budgetError = errorText(error)
    }
    let status: HostStatusPayload | undefined
    let statusError: string | undefined
    try {
      status = await request<HostStatusPayload>('/status', { signal })
    } catch (error) {
      statusError = errorText(error)
    }
    return {
      usage,
      ...(budget === undefined ? {} : { budget }),
      ...(budgetError === undefined ? {} : { budgetError }),
      ...(status === undefined ? {} : { status }),
      ...(statusError === undefined ? {} : { statusError }),
    }
  })

  const [budgetView, setBudgetView] = useState<SessionBudgetView | undefined>(undefined)
  const [totalText, setTotalText] = useState('')
  const [inputText, setInputText] = useState('')
  const [outputText, setOutputText] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState<'save' | 'clear' | undefined>(undefined)
  const [saveError, setSaveError] = useState<string>()
  const [notice, setNotice] = useState<string>()

  useEffect(() => {
    if (state.data?.budget === undefined) return
    setBudgetView(state.data.budget)
    setTotalText(limitText(state.data.budget.budget?.maxTotalTokens))
    setInputText(limitText(state.data.budget.budget?.maxInputTokens))
    setOutputText(limitText(state.data.budget.budget?.maxOutputTokens))
  }, [state.data])

  const usage = state.data?.usage
  const budget = budgetView?.budget
  const budgetUsage = budgetView?.usage
  const context = state.data?.status?.context

  const costText = useMemo(() => {
    if (usage === undefined) return '未知'
    return usage.total === undefined ? '未知' : money(usage.total)
  }, [usage])

  const saveBudget = async (): Promise<void> => {
    const total = parseLimit(totalText, true)
    const input = parseLimit(inputText, false)
    const output = parseLimit(outputText, false)
    const errors: Record<string, string | undefined> = {
      total: total.error,
      input: input.error,
      output: output.error,
    }
    setFieldErrors(errors)
    if (errors.total !== undefined || errors.input !== undefined || errors.output !== undefined) return
    if (total.value === undefined) return
    const next: SessionBudgetStatus = {
      maxTotalTokens: total.value,
      ...(input.value === undefined ? {} : { maxInputTokens: input.value }),
      ...(output.value === undefined ? {} : { maxOutputTokens: output.value }),
    }
    setSaving('save')
    setSaveError(undefined)
    setNotice(undefined)
    try {
      const view = await writeSessionBudget(next)
      setBudgetView(view)
      setNotice(`已写入预算：${formatTokens(total.value)} tokens 上限。`)
      state.reload()
    } catch (error) {
      setSaveError(errorText(error))
    } finally {
      setSaving(undefined)
    }
  }

  const clearBudget = async (): Promise<void> => {
    setSaving('clear')
    setSaveError(undefined)
    setNotice(undefined)
    try {
      const view = await writeSessionBudget(null)
      setBudgetView(view)
      setTotalText('')
      setInputText('')
      setOutputText('')
      setNotice('已清除会话预算。')
      state.reload()
    } catch (error) {
      setSaveError(errorText(error))
    } finally {
      setSaving(undefined)
    }
  }

  const contextRatio = context?.ratio !== undefined
    ? context.ratio
    : context?.estimatedInputTokens !== undefined && context.contextWindow !== undefined && context.contextWindow > 0
      ? context.estimatedInputTokens / context.contextWindow
      : undefined

  const budgetRatio = budget?.maxTotalTokens !== undefined && budgetUsage?.totalTokens !== undefined
    ? budgetUsage.totalTokens / budget.maxTotalTokens
    : undefined

  if (state.loading && state.data === undefined) {
    return (
      <div className="sf-root">
        <Loading rows={5} label="正在读取用量" />
      </div>
    )
  }

  if (state.error !== undefined && state.data === undefined) {
    return (
      <div className="sf-root">
        <Failure message={state.error} onRetry={state.reload} />
      </div>
    )
  }

  return (
    <div className="sf-root">
      <Section
        title="会话用量"
        hint={usage === undefined ? undefined : usage.sessionId}
        actions={<Action icon="refresh" label="刷新用量" busy={state.loading} onClick={state.reload} />}
      >
        <SessionScopeNote hostSessionId={usage?.sessionId ?? state.data?.status?.sessionId} />
        {usage === undefined ? null : (
          <>
            <div className="sf-metrics">
              <div className="sf-metric">
                <span className="sf-metric-value">{usage.calls}</span>
                <span className="sf-metric-label">模型调用</span>
              </div>
              <div className="sf-metric">
                <span className="sf-metric-value">{formatTokens(usage.inputTokens)}</span>
                <span className="sf-metric-label">输入 token</span>
              </div>
              <div className="sf-metric">
                <span className="sf-metric-value">{formatTokens(usage.outputTokens)}</span>
                <span className="sf-metric-label">输出 token</span>
              </div>
              <div className="sf-metric">
                <span className="sf-metric-value">{costText}</span>
                <span className="sf-metric-label">
                  成本{usage.currency === undefined ? '' : ` · ${usage.currency}`}
                </span>
              </div>
            </div>
            {usage.total === undefined ? (
              <p className="sf-note">
                {usage.calls === 0
                  ? '还没有调用，所以没有成本。'
                  : '没有可计价的调用：服务端没有返回金额，这里不按猜测的单价折算。'}
              </p>
            ) : null}
            {usage.unknownCalls > 0 ? (
              <p className="sf-note" data-tone="warning">
                <Chip tone="warning">{usage.unknownCalls} 次</Chip> 调用的模型不在价格表里，成本未计入。
              </p>
            ) : null}
            {usage.models.length === 0 ? (
              <Empty
                icon="usage"
                title={usage.calls === 0 ? '这个会话还没有模型调用' : '服务端没有按模型拆分用量'}
                detail={usage.calls === 0 ? '发出第一条消息后，这里会按模型列出用量与成本。' : undefined}
              />
            ) : (
              <div className="sf-card">
                {usage.models.map((row) => (
                  <div className="sf-row sf-row-block" key={row.model}>
                    <div className="sf-row-head">
                      <span className="sf-row-body">
                        <span className="sf-row-title sf-mono" title={row.model}>{row.model}</span>
                        <span className="sf-row-meta sf-stats">
                          <span className="sf-meta-text">调用 {row.calls}</span>
                          <span className="sf-meta-text">输入 {formatTokens(row.inputTokens)}</span>
                          <span className="sf-meta-text">输出 {formatTokens(row.outputTokens)}</span>
                          <span className="sf-meta-text">成本 {row.total === undefined ? '未知' : money(row.total)}</span>
                        </span>
                      </span>
                    </div>
                  </div>
                ))}
                <div className="sf-row sf-row-block sf-total">
                  <div className="sf-row-head">
                    <span className="sf-row-body">
                      <span className="sf-row-title">合计</span>
                      <span className="sf-row-meta sf-stats">
                        <span className="sf-meta-text">调用 {usage.calls}</span>
                        <span className="sf-meta-text">输入 {formatTokens(usage.inputTokens)}</span>
                        <span className="sf-meta-text">输出 {formatTokens(usage.outputTokens)}</span>
                        <span className="sf-meta-text">成本 {costText}</span>
                      </span>
                    </span>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </Section>

      <Section title="上下文压力" hint={<ReadOnly />}>
        {state.data?.statusError === undefined ? null : (
          <p className="sf-note" data-tone="warning">读取宿主状态失败：{state.data.statusError}</p>
        )}
        {context === undefined ? (
          <p className="sf-note">宿主没有报告上下文压力（`/api/status` 没有 context 字段），这里不补数字。</p>
        ) : (
          <>
            <Meter
              label="下一轮估计的输入"
              detail={context.contextWindow === undefined
                ? '上下文窗口未知'
                : `${formatTokens(context.estimatedInputTokens ?? 0)} / ${formatTokens(context.contextWindow)} tokens`}
              ratio={contextRatio}
            />
            {context.partial === true ? (
              <p className="sf-note">宿主只给出了部分估算（partial），比例仅供参考。</p>
            ) : null}
            {context.contextWindow === undefined ? (
              <p className="sf-note">宿主没有报告上下文窗口大小。</p>
            ) : null}
          </>
        )}
      </Section>

      <Section
        title="会话预算"
        hint={<Chip>写入宿主当前会话</Chip>}
        actions={(
          <Action
            tone="danger"
            icon="trash"
            label="清除预算"
            busy={saving === 'clear'}
            disabled={saving !== undefined}
            onClick={() => void clearBudget()}
          />
        )}
      >
        <SessionScopeNote hostSessionId={state.data?.status?.sessionId ?? usage?.sessionId} />
        {state.data?.budgetError === undefined ? null : (
          <p className="sf-note" data-tone="warning">读取预算失败：{state.data.budgetError}</p>
        )}
        {budget === undefined ? (
          <p className="sf-note">当前会话没有设置预算。</p>
        ) : (
          <div className="sf-budget-view">
            <Meter
              label="总预算"
              detail={budgetUsage?.totalTokens === undefined
                ? `上限 ${formatTokens(budget.maxTotalTokens ?? 0)}；累计用量未知`
                : `${formatTokens(budgetUsage.totalTokens)} / ${formatTokens(budget.maxTotalTokens ?? 0)} tokens`}
              ratio={budgetRatio}
            />
            {budget.maxInputTokens === undefined ? null : (
              <Meter
                label="输入上限"
                detail={budgetUsage?.inputTokens === undefined
                  ? `上限 ${formatTokens(budget.maxInputTokens)}；累计输入未知`
                  : `${formatTokens(budgetUsage.inputTokens)} / ${formatTokens(budget.maxInputTokens)}`}
                ratio={budgetUsage?.inputTokens === undefined ? undefined : budgetUsage.inputTokens / budget.maxInputTokens}
              />
            )}
            {budget.maxOutputTokens === undefined ? null : (
              <Meter
                label="输出上限"
                detail={budgetUsage?.outputTokens === undefined
                  ? `上限 ${formatTokens(budget.maxOutputTokens)}；累计输出未知`
                  : `${formatTokens(budgetUsage.outputTokens)} / ${formatTokens(budget.maxOutputTokens)}`}
                ratio={budgetUsage?.outputTokens === undefined ? undefined : budgetUsage.outputTokens / budget.maxOutputTokens}
              />
            )}
          </div>
        )}

        <div className="sf-form">
          <label className="sf-field">
            <span>maxTotalTokens（必填）</span>
            <input
              className="sf-input sf-mono"
              value={totalText}
              onChange={(event) => setTotalText(event.target.value)}
              placeholder="例如 200000"
              inputMode="numeric"
              aria-invalid={fieldErrors.total === undefined ? undefined : true}
            />
            {fieldErrors.total === undefined ? null : <span className="sf-field-error">{fieldErrors.total}</span>}
          </label>
          <label className="sf-field">
            <span>maxInputTokens（可选）</span>
            <input
              className="sf-input sf-mono"
              value={inputText}
              onChange={(event) => setInputText(event.target.value)}
              placeholder="留空表示不限"
              inputMode="numeric"
              aria-invalid={fieldErrors.input === undefined ? undefined : true}
            />
            {fieldErrors.input === undefined ? null : <span className="sf-field-error">{fieldErrors.input}</span>}
          </label>
          <label className="sf-field">
            <span>maxOutputTokens（可选）</span>
            <input
              className="sf-input sf-mono"
              value={outputText}
              onChange={(event) => setOutputText(event.target.value)}
              placeholder="留空表示不限"
              inputMode="numeric"
              aria-invalid={fieldErrors.output === undefined ? undefined : true}
            />
            {fieldErrors.output === undefined ? null : <span className="sf-field-error">{fieldErrors.output}</span>}
          </label>
        </div>
        <div className="sf-form-foot">
          <Action tone="primary" label="保存预算" busy={saving === 'save'} onClick={() => void saveBudget()}>
            保存预算
          </Action>
          <span className="sf-meta-text">预算是会话累计值；`null` 表示清除。</span>
        </div>
        {saveError === undefined ? null : <Failure message={saveError} />}
        {notice === undefined ? null : <p className="sf-note" data-tone="success" role="status">{notice}</p>}
      </Section>
    </div>
  )
}

