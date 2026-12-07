/**
 * 选区与配对：从可见历史里挑一个可以安全结束跨度的位置，并决定保留多少
 * 原文。
 *
 * 安全边界用正向 open 集扫描：跨度内每个 assistant toolCall 都必须已经出现
 * 结果，且下一条不能是 tool 消息。保留量取「最贴近末尾、尾部价仍 ≥ retain」
 * 的起点；预算内找不到安全边界时，只有激进模式（溢出/无容量）才退到更靠前
 * 的边界。
 *
 * @module @new-harness/compaction/selection
 */

import type { MessageEntry } from './types.ts'
import { isCheckpointMessage } from './checkpoint.ts'

/** 上一条检查点在日志里的位置：事件自身 seq 与它覆盖到的 endSeq。 */
export interface CheckpointAnchor {
  /** 检查点事件的 seq。 */
  readonly eventSeq: number
  /** 检查点跨度结束的 seq。 */
  readonly endSeq: number
}

/** `selectBoundary()` 的输入。 */
export interface SelectBoundaryInput {
  /** 带位置的全部可见消息。 */
  readonly entries: readonly MessageEntry[]
  /** 与 `entries` 对齐的文本价。 */
  readonly prices: readonly number[]
  /** 期望保留的尾部原文 token。 */
  readonly retain: number
  /** 预算内没有安全边界时是否退到更靠前的边界。 */
  readonly aggressive?: boolean
  /** 上一条检查点；压缩跨度必须覆盖它。 */
  readonly previousCheckpoint?: CheckpointAnchor
}

/** 选中的跨度。 */
export interface BoundaryPlan {
  /** 跨度终点在 `entries` 里的下标。 */
  readonly endIndex: number
  /** 跨度终点的锚点 seq，可直接写成检查点的 `endSeq`。 */
  readonly endSeq: number
  /** 跨度内的可见消息，按原顺序。 */
  readonly span: readonly MessageEntry[]
}

/**
 * 扫出全部安全边界下标。
 *
 * 两个条件同时满足：到当前位置为止 `[0..i]` 内每个 assistant toolCall 都有
 * 结果（open 集为空），且下一条不是 tool 消息（尾部不能以孤立结果开头）。
 * @param entries - 带位置的可见消息。
 * @returns 升序的安全边界下标。
 */
export function safeBoundaries(entries: readonly MessageEntry[]): readonly number[] {
  const open = new Set<string>()
  const safe: number[] = []
  for (let index = 0; index < entries.length; index += 1) {
    const message = entries[index]!.message
    if (message.role === 'assistant' && message.toolCalls !== undefined) {
      for (const call of message.toolCalls) open.add(String(call.callId))
    }
    if (message.role === 'tool') open.delete(String(message.callId))
    if (open.size > 0) continue
    const next = entries[index + 1]
    if (next !== undefined && next.message.role === 'tool') continue
    safe.push(index)
  }
  return safe
}

/**
 * 找保留量起点：最大的 j，使 `sum(prices[j..last]) >= retain`。
 * @param prices - 与可见消息对齐的文本价。
 * @param retain - 期望保留的 token。
 * @returns 起点下标；历史总量都小于 retain 时为 undefined。
 */
export function keeperStartIndex(prices: readonly number[], retain: number): number | undefined {
  let sum = 0
  for (let index = prices.length - 1; index >= 0; index -= 1) {
    sum += prices[index]!
    if (sum >= retain) return index
  }
  return undefined
}

/**
 * 在升序下标里找最大的、小于 `limit` 的下标。
 * @param indices - 升序下标。
 * @param limit - 上界（不含）。
 * @returns 下标；没有满足项时为 undefined。
 */
function largestBelow(indices: readonly number[], limit: number): number | undefined {
  for (let index = indices.length - 1; index >= 0; index -= 1) {
    if (indices[index]! < limit) return indices[index]
  }
  return undefined
}

/**
 * 选择本次压缩的跨度。
 *
 * 规则依次是：保留量起点、预算内安全边界、激进回退、尾部非空且末条不是
 * 检查点、必须有新内容、跨度必须覆盖上一条检查点。
 * @param input - 可见消息、价格、保留量与上一条检查点。
 * @returns 选中的跨度；不可压时为 undefined。
 */
export function selectBoundary(input: SelectBoundaryInput): BoundaryPlan | undefined {
  const { entries, prices, previousCheckpoint } = input
  if (entries.length !== prices.length) {
    throw new Error('compaction selection: prices must align with entries')
  }
  const last = entries.length - 1
  if (last < 1) return undefined
  const keeperStart = keeperStartIndex(prices, input.retain)
  if (keeperStart === undefined) return undefined
  const safe = safeBoundaries(entries)
  let endIndex = largestBelow(safe, keeperStart)
  if (endIndex === undefined && input.aggressive === true) endIndex = largestBelow(safe, last)
  if (endIndex === undefined) return undefined
  if (endIndex >= last) return undefined
  if (isCheckpointMessage(entries[last]!.message)) return undefined
  if (previousCheckpoint !== undefined) {
    const endSeq = entries[endIndex]!.seq
    if (endSeq < previousCheckpoint.eventSeq) return undefined
    if (!entries.some((entry) => entry.seq > previousCheckpoint.endSeq)) return undefined
  }
  return Object.freeze({
    endIndex,
    endSeq: entries[endIndex]!.seq,
    span: Object.freeze(entries.slice(0, endIndex + 1)),
  })
}
