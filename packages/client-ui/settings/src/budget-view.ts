/**
 * 会话预算页的纯逻辑：视图摘要、表单草稿/校验与状态 reducer。
 *
 * 组件只负责渲染与触发回调；加载、保存、清除的成功/失败转换都在这里，测试可以
 * 不挂 DOM 覆盖「错误不改本地状态」这类规则。
 *
 * @module @new-harness/client-ui-settings/budget-view
 */

import type {
  SessionBudgetStatus,
  SessionBudgetView,
} from '@new-harness/client-ui-core/harness-runtime'

/** 表单里的三个输入框；值保持字符串。 */
export interface BudgetDraft {
  /** maxTotalTokens；必填。 */
  readonly total: string
  /** maxInputTokens；可选。 */
  readonly input: string
  /** maxOutputTokens；可选。 */
  readonly output: string
}

/** 表单字段名。 */
export type BudgetField = 'total' | 'input' | 'output'

/** 一次表单校验的结果；`budget` 与 `error` 二选一。 */
export interface BudgetDraftResult {
  /** 校验通过时的预算。 */
  readonly budget?: SessionBudgetStatus
  /** 校验失败时的字段。 */
  readonly field?: BudgetField
  /** 校验失败的说明。 */
  readonly error?: string
}

/** 预算页的可展示摘要。 */
export interface BudgetSummary {
  /** 当前会话是否设置了预算。 */
  readonly hasBudget: boolean
  /** 总预算。 */
  readonly maxTotal?: number
  /** 输入侧预算。 */
  readonly maxInput?: number
  /** 输出侧预算。 */
  readonly maxOutput?: number
  /** 已用输入。 */
  readonly usedInput: number
  /** 已用输出。 */
  readonly usedOutput: number
  /** 已用总量。 */
  readonly usedTotal: number
  /**
   * 总预算减去已用；没有预算时省略。
   *
   * 可能为负（已超限），UI 展示时再显示 0 与超出量。
   */
  readonly remaining?: number
  /** 是否已经越过任一上限。 */
  readonly overLimit: boolean
  /** 每一处超限的可读说明，例如 `total 1200/1000`。 */
  readonly overReasons: readonly string[]
}

/** 预算页 reducer 的状态。 */
export interface BudgetState {
  /** 最近一次成功读取/保存的视图；`null` 表示还没读到。 */
  readonly view: SessionBudgetView | null
  /** 首次读取中。 */
  readonly loading: boolean
  /** 保存/清除请求进行中。 */
  readonly busy: boolean
  /** 最近一次错误；成功后清空。 */
  readonly error?: string
}

/** 预算页 reducer 的动作。 */
export type BudgetAction =
  | { readonly type: 'loading' }
  | { readonly type: 'loaded'; readonly view: SessionBudgetView }
  | { readonly type: 'saving' }
  | { readonly type: 'saved'; readonly view: SessionBudgetView }
  | { readonly type: 'failed'; readonly error: string }

/** 初始状态：还没有视图，正在读取。 */
export const INITIAL_BUDGET_STATE: BudgetState = Object.freeze({
  view: null,
  loading: true,
  busy: false,
})

/**
 * 预算页 reducer。
 *
 * `failed` 只记录错误并结束 busy，**保留**已有视图——保存失败时页面上的数字不回退
 * 成半成品；`saved` 才替换视图。
 * @param state - 当前状态。
 * @param action - 事件。
 * @returns 新状态。
 */
export function budgetReducer(state: BudgetState, action: BudgetAction): BudgetState {
  switch (action.type) {
    case 'loading':
      return { ...state, loading: true, busy: false, error: undefined }
    case 'loaded':
      return { view: action.view, loading: false, busy: false }
    case 'saving':
      return { ...state, busy: true, error: undefined }
    case 'saved':
      return { view: action.view, loading: false, busy: false }
    case 'failed':
      return { ...state, loading: false, busy: false, error: action.error }
    default:
      return state
  }
}

/**
 * 把服务端视图整理成展示摘要。
 * @param view - 预算视图；`null` 视为没有数据。
 * @returns 摘要。
 */
export function summarizeBudget(view: SessionBudgetView | null): BudgetSummary {
  const budget = view?.budget
  const usage = view?.usage
  const usedInput = usage?.inputTokens ?? 0
  const usedOutput = usage?.outputTokens ?? 0
  const usedTotal = usage?.totalTokens ?? usedInput + usedOutput
  const overReasons: string[] = []
  if (budget?.maxTotalTokens !== undefined && usedTotal > budget.maxTotalTokens) {
    overReasons.push(`total ${usedTotal}/${budget.maxTotalTokens}`)
  }
  if (budget?.maxInputTokens !== undefined && usedInput > budget.maxInputTokens) {
    overReasons.push(`input ${usedInput}/${budget.maxInputTokens}`)
  }
  if (budget?.maxOutputTokens !== undefined && usedOutput > budget.maxOutputTokens) {
    overReasons.push(`output ${usedOutput}/${budget.maxOutputTokens}`)
  }
  return {
    hasBudget: budget?.maxTotalTokens !== undefined,
    ...(budget?.maxTotalTokens === undefined ? {} : { maxTotal: budget.maxTotalTokens }),
    ...(budget?.maxInputTokens === undefined ? {} : { maxInput: budget.maxInputTokens }),
    ...(budget?.maxOutputTokens === undefined ? {} : { maxOutput: budget.maxOutputTokens }),
    usedInput,
    usedOutput,
    usedTotal,
    ...(budget?.maxTotalTokens === undefined ? {} : { remaining: budget.maxTotalTokens - usedTotal }),
    overLimit: overReasons.length > 0,
    overReasons: Object.freeze(overReasons),
  }
}

/**
 * 把服务端预算填回表单。
 * @param view - 预算视图。
 * @returns 表单草稿。
 */
export function draftFromView(view: SessionBudgetView | null): BudgetDraft {
  const budget = view?.budget
  return {
    total: budget?.maxTotalTokens === undefined ? '' : String(budget.maxTotalTokens),
    input: budget?.maxInputTokens === undefined ? '' : String(budget.maxInputTokens),
    output: budget?.maxOutputTokens === undefined ? '' : String(budget.maxOutputTokens),
  }
}

/**
 * 读一个正整数输入。
 * @param raw - 输入框内容。
 * @returns 数字；空串或非法时为 undefined。
 */
function positiveInteger(raw: string): number | undefined {
  const text = raw.trim()
  if (text === '') return undefined
  const value = Number(text)
  return Number.isInteger(value) && value > 0 ? value : undefined
}

/**
 * 校验表单并生成预算对象。
 *
 * 与 `POST /api/session/budget` 的校验一致：`maxTotalTokens` 必填且为正整数；
 * 分项可选，但给了就必须是正整数；分项存在时不能没有 total。
 * @param draft - 表单草稿。
 * @returns 预算或字段级错误。
 */
export function parseBudgetDraft(draft: BudgetDraft): BudgetDraftResult {
  const total = positiveInteger(draft.total)
  if (draft.total.trim() === '') {
    return { field: 'total', error: 'maxTotalTokens 必填' }
  }
  if (total === undefined) {
    return { field: 'total', error: 'maxTotalTokens 必须是正整数' }
  }
  const input = draft.input.trim() === '' ? undefined : positiveInteger(draft.input)
  if (draft.input.trim() !== '' && input === undefined) {
    return { field: 'input', error: 'maxInputTokens 必须是正整数（或留空）' }
  }
  const output = draft.output.trim() === '' ? undefined : positiveInteger(draft.output)
  if (draft.output.trim() !== '' && output === undefined) {
    return { field: 'output', error: 'maxOutputTokens 必须是正整数（或留空）' }
  }
  const budget: SessionBudgetStatus = Object.freeze({
    maxTotalTokens: total,
    ...(input === undefined ? {} : { maxInputTokens: input }),
    ...(output === undefined ? {} : { maxOutputTokens: output }),
  })
  return { budget }
}
