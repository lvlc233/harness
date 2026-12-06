/**
 * 会话投影：从 record 事件派生每轮的摘要，供 CLI/UI 读，而不需要重放模型历史。
 *
 * 只认当前格式的 `turn/start` / `turn/end` / `step/*` 生命周期事件；没有这些
 * 事件的日志直接报错，不按消息分组猜一条退化时间线。每轮同时带一份原始
 * 事件切片，UI 用它重放工具卡、错误与 usage，而不是只看摘要文本。只服务审计
 * 与请求重建的事件（`request/snapshot`）留在 record 里、不进这份切片。
 *
 * @module @new-harness/session-projection
 */

import type { RecordEvent } from '@new-harness/record'

/** 一轮的投影摘要。 */
export interface TurnSummary {
  /** 1-based 轮次。 */
  readonly turn: number
  /** `turn/start` 的 seq；老会话为对应 user/message 的 seq。 */
  readonly startSeq: number
  /** `turn/end` 的 seq；未结束或老会话时省略。 */
  readonly endSeq?: number
  /** 触发这一轮的输入。 */
  readonly input: string
  /** 已开始的 step 数；老会话省略。 */
  readonly steps?: number
  /** 结束结果；未结束或老会话时省略。 */
  readonly outcome?: 'completed' | 'failed' | 'cancelled'
  /** 这一轮请求的工具调用总数；老会话省略。 */
  readonly toolCalls?: number
  /** 这一轮的真实模型尝试数（成功、失败、取消都算）；老会话省略。 */
  readonly attempts?: number
  /** 这一轮输入 token 总数：来自各 attempt 的 usage；一次都没有时省略。 */
  readonly inputTokens?: number
  /** 这一轮输出 token 总数：来自各 attempt 的 usage；一次都没有时省略。 */
  readonly outputTokens?: number
  /** 这一轮最后一条 assistant 文本；没有时省略。 */
  readonly reply?: string
  /**
   * 这一轮的原始 record 事件切片，供 UI 重放工具卡、错误与 usage。
   *
   * 切法：`turn/start` 到 `turn/end`（两端都含，未闭合时切到日志末尾）；
   * 老会话没有 turn 事件，切到下一条 `user/message` 之前。读取方不需要
   * 再按 seq 过滤，切片本身就是这一轮的全部证据。只服务审计与重建的事件
   * （`request/snapshot`）不进切片——它们只留在 record 里；数组与元素都可
   * 安全 JSON 序列化（事件对象在 append 时已冻结）。
   */
  readonly events: readonly RecordEvent[]
}

/**
 * UI 侧的事件切片：去掉只服务审计与重建的 `request/snapshot`。
 *
 * 快照每步一条，体积上是「模型可见输入」的增量，页面重放文本、工具卡与错误
 * 用不到它；但它是重建请求的唯一依据，所以 record 里必须保留。这里只做投影
 * 过滤，不改日志。
 * @param events - 本轮事件切片（两端含）。
 * @returns 过滤后的事件，顺序不变。
 */
function uiEvents(events: readonly RecordEvent[]): readonly RecordEvent[] {
  return events.filter((event) => event.type !== 'request/snapshot')
}

/**
 * 判断一个值是不是有限数字。
 * @param value - 待判断的值。
 * @returns 是有限数字时为 true。
 */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 投影全部轮次。
 *
 * 当前格式只有一个入口：日志必须带 `turn/start`；缺了它就没有轮次边界，
 * 直接报错而不是按消息猜分轮。
 * @param events - 按 seq 排序的 record 事件。
 * @returns 轮次摘要。
 */
export function projectTurns(events: readonly RecordEvent[]): readonly TurnSummary[] {
  // 空日志没有轮，返回空数组；有事件却没有 turn/start 才是格式错误。
  if (events.length === 0) return Object.freeze([])
  if (!events.some((event) => event.type === 'turn/start')) {
    throw new Error('session projection requires turn/start events; this log has no lifecycle events')
  }
  return projectLifecycle(events)
}

/**
 * 使用 turn/step 事件投影。
 * @param events - record 事件。
 * @returns 轮次摘要。
 */
function projectLifecycle(events: readonly RecordEvent[]): readonly TurnSummary[] {
  const turns: TurnSummary[] = []
  let current: {
    turn: number
    startSeq: number
    input: string
    steps: number
    toolCalls: number
    attempts: number
    inputTokens: number
    outputTokens: number
    usageSeen: boolean
    outcome?: TurnSummary['outcome']
    endSeq?: number
    reply?: string
  } | undefined
  let count = 0
  /** 当前轮在 `events` 里的起点下标；关闭时按它切片。 */
  let from = 0

  /**
   * 收尾当前轮，事件切到 `to`（含）。
   * @param to - 切片的最后一个下标。
   */
  const close = (to: number): void => {
    if (current === undefined) return
    turns.push(Object.freeze({
      turn: current.turn,
      startSeq: current.startSeq,
      ...(current.endSeq === undefined ? {} : { endSeq: current.endSeq }),
      input: current.input,
      steps: current.steps,
      ...(current.outcome === undefined ? {} : { outcome: current.outcome }),
      toolCalls: current.toolCalls,
      attempts: current.attempts,
      ...(current.usageSeen
        ? { inputTokens: current.inputTokens, outputTokens: current.outputTokens }
        : {}),
      ...(current.reply === undefined ? {} : { reply: current.reply }),
      events: Object.freeze(uiEvents(events.slice(from, to + 1))),
    }))
    current = undefined
  }

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    if (event.type === 'turn/start') {
      // 上一轮的事件到这一条之前为止：turn/start 属于新一轮。
      close(index - 1)
      count += 1
      from = index
      const data = event.data as { input?: unknown }
      if (typeof data.input !== 'string') {
        throw new Error(`session projection: turn/start at seq ${event.seq} has no input`)
      }
      current = {
        turn: count,
        startSeq: event.seq,
        input: data.input,
        steps: 0,
        toolCalls: 0,
        attempts: 0,
        inputTokens: 0,
        outputTokens: 0,
        usageSeen: false,
      }
      continue
    }
    if (current === undefined) continue
    if (event.type === 'step/start') {
      const data = event.data as { index?: unknown }
      if (!isFiniteNumber(data.index)) {
        throw new Error(`session projection: step/start at seq ${event.seq} has no numeric index`)
      }
      current.steps = Math.max(current.steps, data.index)
    } else if (event.type === 'step/end') {
      const data = event.data as { toolCalls?: unknown }
      if (!isFiniteNumber(data.toolCalls)) {
        throw new Error(`session projection: step/end at seq ${event.seq} has no numeric toolCalls`)
      }
      current.toolCalls += data.toolCalls
    } else if (event.type === 'assistant/attempt') {
      // 每次真实 provider 调用一条 attempt；token 用量只在 attempt 上。
      const data = event.data as {
        usage?: { inputTokens?: unknown; outputTokens?: unknown }
      }
      current.attempts += 1
      if (data.usage !== undefined) {
        const inputTokens = data.usage.inputTokens ?? 0
        const outputTokens = data.usage.outputTokens ?? 0
        if (!isFiniteNumber(inputTokens) || !isFiniteNumber(outputTokens)) {
          throw new Error(`session projection: assistant/attempt at seq ${event.seq} has non-numeric usage`)
        }
        current.usageSeen = true
        current.inputTokens += inputTokens
        current.outputTokens += outputTokens
      }
    } else if (event.type === 'assistant/message') {
      const data = event.data as { content?: unknown }
      if (typeof data.content !== 'string') {
        throw new Error(`session projection: assistant/message at seq ${event.seq} has no content`)
      }
      current.reply = data.content
    } else if (event.type === 'turn/end') {
      const data = event.data as { steps?: unknown; outcome?: unknown }
      if (!isFiniteNumber(data.steps)) {
        throw new Error(`session projection: turn/end at seq ${event.seq} has no numeric steps`)
      }
      if (data.outcome !== 'completed' && data.outcome !== 'failed' && data.outcome !== 'cancelled') {
        throw new Error(`session projection: turn/end at seq ${event.seq} has an invalid outcome`)
      }
      current.outcome = data.outcome
      current.endSeq = event.seq
      current.steps = Math.max(current.steps, data.steps)
      close(index)
    }
  }
  close(events.length - 1)
  return Object.freeze(turns)
}
