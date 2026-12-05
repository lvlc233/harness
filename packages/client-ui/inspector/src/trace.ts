/**
 * Inspector 轨迹 tab 的纯逻辑：把 `/api/trace` 的 turn→step→model/tool 树压成
 * 可渲染行、决定时间显示、选中详情字段。与 React 无关，便于契约测试。
 *
 * @module @new-harness/client-ui-inspector/trace
 */

import { clockTime, formatDurationMs } from '@new-harness/client-ui-core/format'
import type {
  HarnessTraceModel,
  HarnessTracePayload,
  HarnessTraceSpan,
  HarnessTraceStep,
  HarnessTraceTool,
  HarnessTraceTurn,
} from '@new-harness/client-ui-core/harness-runtime'

/** 轨迹树压平后的一行。 */
export interface TraceRow {
  /** span。 */
  readonly span: HarnessTraceSpan
  /** 缩进层级：turn=0，step=1，model/tool=2。 */
  readonly depth: 0 | 1 | 2
  /** 行标签，不含时间/状态。 */
  readonly label: string
}

/**
 * 把轨迹树按 turn → step → model/tool 的顺序压平；保持服务端顺序，不排序。
 * @param turns - 服务端轨迹树。
 * @returns 可渲染行。
 */
export function flattenTrace(turns: readonly HarnessTraceTurn[]): TraceRow[] {
  const rows: TraceRow[] = []
  for (const turn of turns) {
    rows.push({ span: turn, depth: 0, label: turn.name })
    for (const step of turn.steps) {
      rows.push({ span: step, depth: 1, label: stepLabel(step) })
      for (const model of step.models) rows.push({ span: model, depth: 2, label: model.name })
      for (const tool of step.tools) rows.push({ span: tool, depth: 2, label: tool.name })
    }
  }
  return rows
}

/**
 * step 行的标签：显示步号，不填默认值。
 * @param step - step span。
 * @returns 标签。
 */
export function stepLabel(step: HarnessTraceStep): string {
  return `step ${step.step}`
}

/** 时间显示。 */
export type TraceTiming =
  | { readonly kind: 'running'; readonly label: string }
  | { readonly kind: 'done'; readonly label: string }
  | { readonly kind: 'missing'; readonly label: string }

/**
 * 计算一个 span 的时间显示。
 *
 * 进行中的 span 只显示开始时刻，绝不把“当前时间 − 开始时间”当成耗时；
 * 已结束的 span 用服务端记录的 durationMs。
 * @param span - span。
 * @returns 时间显示。
 */
export function timingOf(span: HarnessTraceSpan): TraceTiming {
  if (span.status === 'running') {
    return { kind: 'running', label: `开始 ${clockTime(span.startAt)}` }
  }
  if (!Number.isFinite(span.durationMs) || span.durationMs < 0) {
    return { kind: 'missing', label: '—' }
  }
  return { kind: 'done', label: formatDurationMs(span.durationMs) }
}

/** 详情里的一行。 */
export interface TraceDetailRow {
  /** 字段名。 */
  readonly label: string
  /** 字段值。 */
  readonly value: string
}

/**
 * 旧构成模式留在日志里的字段名。
 *
 * 当前 trace 契约只认 turn/step/model/tool 的 seq、时间、状态、耗时与模型/工具
 * 事实；`step/start.phase`/`node` 与合成标记 `synthetic`/`implicit` 不属于当前
 * 契约。前端不读、不展示它们，也不据此合成 step——缺 `step/start` 的旧日志由
 * 服务端显式报错，前端走错误态。
 */
const LEGACY_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set(['phase', 'node', 'synthetic', 'implicit'])

/**
 * 选中 span 的详情字段；只展示服务端日志里存在的事实。
 * @param span - 选中的 span。
 * @returns 详情行。
 */
export function detailOf(span: HarnessTraceSpan): TraceDetailRow[] {
  const rows: TraceDetailRow[] = [
    { label: 'id', value: span.id },
    { label: '类别', value: span.kind },
    { label: '状态', value: span.status },
    { label: '开始', value: new Date(span.startAt).toISOString() },
    { label: '结束', value: span.endSeq === undefined ? '未记录' : new Date(span.endAt).toISOString() },
    { label: '耗时', value: timingOf(span).label },
    { label: 'seq', value: span.endSeq === undefined ? `${span.startSeq} →` : `${span.startSeq} → ${span.endSeq}` },
  ]
  if (span.kind === 'step') {
    const step = span as HarnessTraceStep
    rows.push({ label: '步号', value: String(step.step) })
    rows.push({ label: '模型调用', value: String(step.models.length) })
    rows.push({ label: '工具调用', value: String(step.tools.length) })
  }
  if (span.kind === 'turn') {
    const turn = span as HarnessTraceTurn
    rows.push({ label: '轮次', value: String(turn.turn) })
    rows.push({ label: '结局', value: turn.outcome ?? '未记录' })
    rows.push({ label: '模型调用', value: String(turn.modelCalls) })
    rows.push({ label: '工具调用', value: String(turn.toolCount) })
  }
  if (span.kind === 'tool' && (span as HarnessTraceTool).callId !== undefined) {
    rows.push({ label: 'callId', value: (span as HarnessTraceTool).callId! })
  }
  for (const [key, value] of Object.entries(span.attributes)) {
    // 旧 phase/node 与合成标记不是当前事实，跳过而不是显示成“属性”。
    if (LEGACY_ATTRIBUTE_KEYS.has(key)) continue
    rows.push({ label: key, value: String(value) })
  }
  return rows
}

/** 轨迹 tab 的视图状态。 */
export type TraceViewState = 'loading' | 'error' | 'empty' | 'ready'

/**
 * 由请求结果决定视图状态：还没结果=`loading`，有错误=`error`，空轨迹=`empty`，
 * 否则 `ready`。组件与测试共用这一判定，避免空态/失败态只存在于 JSX 分支里。
 * @param payload - 服务端载荷；请求未完成时 undefined。
 * @param error - 请求错误；成功时 undefined。
 * @returns 视图状态。
 */
export function traceViewState(
  payload: HarnessTracePayload | undefined,
  error: string | undefined,
): TraceViewState {
  if (error !== undefined) return 'error'
  if (payload === undefined) return 'loading'
  if (payload.trace.length === 0) return 'empty'
  return 'ready'
}

/**
 * 默认选中：第一个 step，没有 step 时选第一个 turn，空轨迹返回 undefined。
 * @param turns - 轨迹树。
 * @returns 默认 span。
 */
export function defaultSelection(turns: readonly HarnessTraceTurn[]): HarnessTraceSpan | undefined {
  return turns[0]?.steps[0] ?? turns[0]
}

/**
 * 在树里按 id 找 span。
 * @param turns - 轨迹树。
 * @param id - span id。
 * @returns span 或 undefined。
 */
export function findSpan(turns: readonly HarnessTraceTurn[], id: string | undefined): HarnessTraceSpan | undefined {
  if (id === undefined) return undefined
  for (const turn of turns) {
    if (turn.id === id) return turn
    for (const step of turn.steps) {
      if (step.id === id) return step
      for (const model of step.models) if (model.id === id) return model
      for (const tool of step.tools) if (tool.id === id) return tool
    }
  }
  return undefined
}

/** 轨迹里可选的模型 span（供详情测试/扩展复用）。 */
export type { HarnessTraceModel, HarnessTraceTool }
