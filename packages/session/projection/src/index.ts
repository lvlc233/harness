/**
 * 会话投影：从 record 事件派生每轮的摘要，供 CLI/UI 读，而不需要重放模型历史。
 *
 * 优先使用 `turn/start` / `turn/end` / `step/*`；老会话没有这些事件时，退回
 * 按 `user/message` 分组成轮，摘要里不给出步数与结果。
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
  /** 这一轮失败的模型尝试数；老会话省略。 */
  readonly attempts?: number
  /** 这一轮输入 token 总数；没有任何 usage 时省略。 */
  readonly inputTokens?: number
  /** 这一轮输出 token 总数；没有任何 usage 时省略。 */
  readonly outputTokens?: number
  /** 这一轮最后一条 assistant 文本；没有时省略。 */
  readonly reply?: string
}

/**
 * 投影全部轮次。
 * @param events - 按 seq 排序的 record 事件。
 * @returns 轮次摘要。
 */
export function projectTurns(events: readonly RecordEvent[]): readonly TurnSummary[] {
  const hasLifecycle = events.some((event) => event.type === 'turn/start')
  return hasLifecycle ? projectLifecycle(events) : projectLegacy(events)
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

  const close = (): void => {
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
    }))
    current = undefined
  }

  for (const event of events) {
    if (event.type === 'turn/start') {
      close()
      count += 1
      const data = event.data as { input: string }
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
    if (event.type === 'step/start') current.steps = Math.max(current.steps, (event.data as { index: number }).index)
    else if (event.type === 'step/end') current.toolCalls += (event.data as { toolCalls: number }).toolCalls
    else if (event.type === 'assistant/attempt') current.attempts += 1
    else if (event.type === 'assistant/message') {
      const data = event.data as {
        content: string
        usage?: { inputTokens?: number; outputTokens?: number }
      }
      current.reply = data.content
      if (data.usage !== undefined) {
        current.usageSeen = true
        current.inputTokens += data.usage.inputTokens ?? 0
        current.outputTokens += data.usage.outputTokens ?? 0
      }
    }
    else if (event.type === 'turn/end') {
      const data = event.data as { steps: number; outcome: TurnSummary['outcome'] }
      current.outcome = data.outcome
      current.endSeq = event.seq
      current.steps = Math.max(current.steps, data.steps)
      close()
    }
  }
  close()
  return Object.freeze(turns)
}

/**
 * 老会话没有 turn 事件：按 user/message 分轮。
 * @param events - record 事件。
 * @returns 轮次摘要。
 */
function projectLegacy(events: readonly RecordEvent[]): readonly TurnSummary[] {
  const turns: Array<{ turn: number; startSeq: number; input: string; reply?: string }> = []
  for (const event of events) {
    if (event.type === 'user/message') {
      turns.push({
        turn: turns.length + 1,
        startSeq: event.seq,
        input: (event.data as { content: string }).content,
      })
    } else if (event.type === 'assistant/message' && turns.length > 0) {
      const last = turns.at(-1)!
      last.reply = (event.data as { content: string }).content
    }
  }
  return Object.freeze(turns.map((turn) => Object.freeze({ ...turn })))
}
