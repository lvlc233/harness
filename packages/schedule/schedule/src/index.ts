/**
 * 定时提醒：到点把一条 prompt 投递给 agent。
 *
 * 一次性定时器；存在内存里，重启即丢。`schedule_create` 只负责安排，
 * 投递后不会自动再排。卸载工具会清理全部定时器。
 *
 * @module @new-harness/schedule
 */

import type { Context } from 'cordis'
import type { AgentHandle } from '@new-harness/agent'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 一个定时任务。 */
export interface ScheduleInfo {
  /** 任务 id。 */
  readonly id: string
  /** 到点投递的 prompt。 */
  readonly prompt: string
  /** 预定投递时间（epoch 毫秒）。 */
  readonly dueAt: number
}

/** `mountScheduleTools()` 的选项。 */
export interface ScheduleToolOptions {
  /** 接收提醒的 agent。 */
  readonly agent: AgentHandle
  /** 当前时间来源；测试用。 */
  readonly now?: () => number
}

/** 最短延迟（秒）。 */
const MIN_DELAY_SECONDS = 0.1

/** 最长延迟（秒）：24 小时。 */
const MAX_DELAY_SECONDS = 86_400

/**
 * 挂载定时工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - 接收提醒的 agent。
 * @returns 移除工具并清理定时器的 disposer。
 */
export function mountScheduleTools(ctx: Context, options: ScheduleToolOptions): () => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const pending = new Map<string, ScheduleInfo>()
  const failed = new Map<string, ScheduleInfo & { readonly error: string }>()
  let counter = 0
  const disposers: Array<() => void> = []

  const createTool: ToolDefinition = {
    name: 'schedule_create',
    description: 'Schedule a one-shot prompt for this agent after a delay.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Prompt to deliver when due.' },
        afterSeconds: { type: 'number', description: 'Delay in seconds (0.1–86400).' },
      },
      required: ['prompt', 'afterSeconds'],
      additionalProperties: false,
    },
    execute: (input): ToolResult => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.prompt !== 'string' || value.prompt.trim().length === 0) {
        throw new Error('"prompt" must be a non-empty string')
      }
      if (
        typeof value.afterSeconds !== 'number'
        || !Number.isFinite(value.afterSeconds)
        || value.afterSeconds < MIN_DELAY_SECONDS
        || value.afterSeconds > MAX_DELAY_SECONDS
      ) {
        throw new Error(`"afterSeconds" must be between ${MIN_DELAY_SECONDS} and ${MAX_DELAY_SECONDS}`)
      }
      counter += 1
      const id = `schedule-${counter}`
      const delay = value.afterSeconds * 1000
      const info: ScheduleInfo = {
        id,
        prompt: value.prompt.trim(),
        dueAt: (options.now ?? Date.now)() + delay,
      }
      const agent = options.agent
      const timer = setTimeout(() => {
        timers.delete(id)
        try {
          agent.send({ content: info.prompt, source: 'schedule' })
          pending.delete(id)
        } catch (error) {
          // 投递失败不能静默消失：把这条留在 failed 里，schedule_list 能读到。
          pending.delete(id)
          failed.set(id, {
            ...info,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }, delay)
      timers.set(id, timer)
      pending.set(id, info)
      return { content: JSON.stringify(info, null, 2) }
    },
  }

  const listTool: ToolDefinition = {
    name: 'schedule_list',
    description: 'List pending scheduled prompts and failed deliveries.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: (): ToolResult => {
      const entries = [...pending.values(), ...failed.values()]
      return {
        content: entries.length === 0 ? '(no pending schedules)' : JSON.stringify(entries, null, 2),
      }
    },
  }

  const cancelTool: ToolDefinition = {
    name: 'schedule_cancel',
    description: 'Cancel a pending scheduled prompt.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Schedule id.' } },
      required: ['id'],
      additionalProperties: false,
    },
    execute: (input): ToolResult => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const id = (input as Record<string, unknown>).id
      if (typeof id !== 'string') throw new Error('"id" must be a string')
      const timer = timers.get(id)
      if (timer !== undefined) {
        clearTimeout(timer)
        timers.delete(id)
        pending.delete(id)
        return { content: `schedule "${id}" cancelled` }
      }
      if (failed.delete(id)) {
        return { content: `schedule "${id}" failed delivery cleared` }
      }
      throw new Error(`unknown schedule "${id}"`)
    },
  }

  for (const tool of [createTool, listTool, cancelTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    pending.clear()
    failed.clear()
  }
}
