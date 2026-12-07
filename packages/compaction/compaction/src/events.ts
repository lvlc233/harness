/**
 * compaction 的事件声明与日志读法。
 *
 * 三个事件都是 log-only：`compaction/prune` 与 `compaction/checkpoint` 带
 * `replace`（替换区间），`compaction/failed` 只记录失败。事件类型通过模块
 * 合并进 record 的 `RecordEventMap`，core 只认识 `replace` 的白名单与形状。
 *
 * @module @new-harness/compaction/events
 */

import type { ModelRoute, ToolSchema } from '@new-harness/llm'
import type { Message, RecordEvent, RecordSeq, TokenUsage } from '@new-harness/record'
import type { CheckpointAnchor } from './selection.ts'
import type { CompactionFailureReason, CompactionTrigger } from './types.ts'

/** 一个替换区间：跨度起点、终点与替换消息。 */
export interface CompactionReplacement {
  /** 跨度起点；检查点恒为 0。 */
  readonly startSeq: RecordSeq
  /** 跨度终点。 */
  readonly endSeq: RecordSeq
  /** 替换后输出的消息。 */
  readonly message: Message
}

/** `compaction/prune`：一条 tool 结果被头+标记+尾替换。 */
export interface CompactionPruneEvent {
  /** 单事件替换，`startSeq === endSeq === 原事件 seq`。 */
  readonly replace: CompactionReplacement
  /** 原文的文本价。 */
  readonly historyBeforeTokens: number
  /** 替换后的文本价。 */
  readonly historyAfterTokens: number
  /** 事件身份：日志里的第几轮。 */
  readonly turn: number
  /** 事件身份：最近的步序号。 */
  readonly step: number
}

/** `compaction/checkpoint`：跨度被一条检查点消息替换。 */
export interface CompactionCheckpointEvent {
  /** 跨度替换；`startSeq` 恒为 0。 */
  readonly replace: CompactionReplacement
  /** 触发来源。 */
  readonly trigger: CompactionTrigger
  /** 事件身份：日志里的第几轮。 */
  readonly turn: number
  /** 事件身份：最近的步序号。 */
  readonly step: number
  /** 摘要实际路由的 provider。 */
  readonly provider: string
  /** 摘要实际路由的 model。 */
  readonly model: string
  /** 摘要调用用量；provider 返回时省略此字段。 */
  readonly usage?: TokenUsage
  /** 跨度内可见消息的文本价。 */
  readonly historyBeforeTokens: number
  /** 检查点消息的文本价。 */
  readonly historyAfterTokens: number
}

/** `compaction/failed`：一次压缩失败；不写替换。 */
export interface CompactionFailedEvent {
  /** 触发来源。 */
  readonly trigger: CompactionTrigger
  /** 事件身份：日志里的第几轮。 */
  readonly turn: number
  /** 事件身份：最近的步序号。 */
  readonly step: number
  /** 稳定失败原因。 */
  readonly reason: CompactionFailureReason
  /** provider 原文等只进日志的说明。 */
  readonly error?: string
  /** 失败前已经产生的用量。 */
  readonly usage?: TokenUsage
}

declare module '@new-harness/record/types' {
  interface RecordEventMap {
    /** 一条 tool 结果的修剪替换。 */
    'compaction/prune': CompactionPruneEvent
    /** 一段跨度被检查点消息替换。 */
    'compaction/checkpoint': CompactionCheckpointEvent
    /** 一次压缩失败。 */
    'compaction/failed': CompactionFailedEvent
  }
}

/** 允许携带 `replace` 的压缩事件类型；与 record 的白名单同源。 */
export const COMPACTION_REPLACEMENT_EVENT_TYPES = Object.freeze([
  'compaction/prune',
  'compaction/checkpoint',
] as const)

/** compaction 声明的全部事件类型。 */
export const COMPACTION_EVENT_TYPES = Object.freeze([
  ...COMPACTION_REPLACEMENT_EVENT_TYPES,
  'compaction/failed',
] as const)

/** 事件里的身份：轮与步序号。 */
export interface EventIdentity {
  /** 到当前为止的轮序号（`turn/start` 条数）。 */
  readonly turn: number
  /** 最近一条 `step/start` 的序号；没有时为 0。 */
  readonly step: number
}

/**
 * 从日志推导事件身份。
 *
 * 手动压缩在空闲时执行，此时得到的是最后一条已记录的身份，不是尚未开始的回合。
 * @param events - 按 seq 递增的事件。
 * @returns 轮与步序号。
 */
export function eventIdentity(events: readonly RecordEvent[]): EventIdentity {
  let turn = 0
  let step = 0
  for (const event of events) {
    if (event.type === 'turn/start') turn += 1
    else if (event.type === 'step/start') {
      const index = (event.data as { readonly index?: unknown }).index
      if (typeof index === 'number' && Number.isInteger(index) && index >= 0) step = index
    }
  }
  return Object.freeze({ turn, step })
}

/**
 * 判断最后一条 turn 是否还没闭合。
 * @param events - 按 seq 递增的事件。
 * @returns 存在未闭合 turn 时为 true。
 */
export function hasOpenTurn(events: readonly RecordEvent[]): boolean {
  let open = false
  for (const event of events) {
    if (event.type === 'turn/start') open = true
    else if (event.type === 'turn/end') open = false
  }
  return open
}

/**
 * 找最近一条检查点。
 * @param events - 按 seq 递增的事件。
 * @returns 检查点事件 seq 与它覆盖到的 endSeq；没有时为 undefined。
 */
export function lastCheckpoint(events: readonly RecordEvent[]): CheckpointAnchor | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.type !== 'compaction/checkpoint') continue
    const data = event.data as CompactionCheckpointEvent
    return Object.freeze({ eventSeq: event.seq, endSeq: data.replace.endSeq })
  }
  return undefined
}

/** 最近一条 `request/header` 里压缩要读的事实。 */
export interface HeaderFacts {
  /** 事件 seq。 */
  readonly seq: RecordSeq
  /** 当步 provider。 */
  readonly provider: string
  /** 当步 model。 */
  readonly model: string
  /** 这次请求的输入估算总量；没有估算时省略。 */
  readonly estimateTotal?: number
}

/**
 * 读最近一条 `request/header`。
 * @param events - 按 seq 递增的事件。
 * @returns 路由与估算；没有 header 时为 undefined。
 */
export function latestHeader(events: readonly RecordEvent[]): HeaderFacts | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.type !== 'request/header') continue
    const data = event.data as {
      readonly provider?: unknown
      readonly model?: unknown
      readonly estimate?: { readonly total?: unknown }
      readonly estimatedInputTokens?: unknown
    }
    if (typeof data.provider !== 'string' || typeof data.model !== 'string') return undefined
    const estimate = data.estimate?.total
    const fallback = data.estimatedInputTokens
    const total = typeof estimate === 'number' && Number.isFinite(estimate)
      ? estimate
      : typeof fallback === 'number' && Number.isFinite(fallback)
        ? fallback
        : undefined
    return Object.freeze({
      seq: event.seq,
      provider: data.provider,
      model: data.model,
      ...(total === undefined ? {} : { estimateTotal: total }),
    })
  }
  return undefined
}

/**
 * 取最后一条 header 的路由。
 * @param events - 按 seq 递增的事件。
 * @returns 路由；没有 header 时为 undefined。
 */
export function lastRoute(events: readonly RecordEvent[]): ModelRoute | undefined {
  const header = latestHeader(events)
  if (header === undefined) return undefined
  return { provider: header.provider, model: header.model }
}

/** 压缩跨度需要的工具声明。 */
export interface SpanTools {
  /** 当步声明的工具 schema；空数组表示声明了、但没有工具。 */
  readonly tools: readonly ToolSchema[]
}

/**
 * 取 `seq <= endSeq` 的最近一条带内容的 `request/snapshot.tools`。
 *
 * 只跳过 hash-only 的快照；有内容但工具字段不可用的快照不猜 schema，返回
 * undefined，由调用方报 `SUMMARY_TOOLS_UNKNOWN`。
 * @param events - 按 seq 递增的事件。
 * @param endSeq - 跨度终点。
 * @returns 工具声明；没有可用快照时为 undefined。
 */
export function spanTools(events: readonly RecordEvent[], endSeq: RecordSeq): SpanTools | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.seq > endSeq) continue
    if (event.type !== 'request/snapshot') continue
    const data = event.data as { readonly snapshot?: unknown }
    if (data.snapshot === undefined) continue
    const snapshot = data.snapshot as { readonly tools?: unknown }
    if (!Array.isArray(snapshot.tools)) return undefined
    return Object.freeze({ tools: snapshot.tools as readonly ToolSchema[] })
  }
  return undefined
}

/**
 * 判断一个错误码是否属于 `compaction/failed.reason`。
 * @param code - 错误码。
 * @returns 是失败原因时为 true。
 */
export function isCompactionFailureReason(code: string): code is CompactionFailureReason {
  switch (code) {
    case 'PRUNE_WRITE_FAILED':
    case 'SUMMARY_TOOLS_UNKNOWN':
    case 'SUMMARY_INPUT_OVER_BUDGET':
    case 'SUMMARY_EMPTY':
    case 'SUMMARY_NOT_SMALLER':
    case 'SUMMARY_FAILED':
    case 'NO_CAPACITY':
    case 'CANCELLED':
      return true
    default:
      return false
  }
}
