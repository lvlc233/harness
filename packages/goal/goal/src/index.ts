/**
 * 目标：一个持久化的当前目标与步骤清单。
 *
 * 存 `<home>/goal.json`，原子写入。步骤用 1-based 下标，方便模型引用。
 * 只维护状态，不驱动轮次，也不自动继续。
 *
 * @module @new-harness/goal
 */

import { join } from 'node:path'
import { unlink } from 'node:fs/promises'
import type { Context } from 'cordis'
import { JsonStore } from '@new-harness/storage'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 一个步骤。 */
export interface GoalStep {
  /** 步骤文本。 */
  readonly text: string
  /** 是否完成。 */
  readonly done: boolean
}

/** 当前目标。 */
export interface GoalState {
  /** 目标原文。 */
  readonly objective: string
  /** 步骤。 */
  readonly steps: readonly GoalStep[]
  /** 创建时间（epoch 毫秒）。 */
  readonly createdAt: number
  /** 最后更新时间（epoch 毫秒）。 */
  readonly updatedAt: number
}

/** `mountGoalTools()` 的选项。 */
export interface GoalToolOptions {
  /** harness home。 */
  readonly home: string
  /** 当前时间来源；测试用。 */
  readonly now?: () => number
}

/**
 * 目标文件路径。
 * @param home - harness home。
 * @returns 绝对路径。
 */
export function goalFile(home: string): string {
  return join(home, 'goal.json')
}

/**
 * 读取当前目标。
 * @param home - harness home。
 * @returns 目标或 undefined。
 */
export async function loadGoal(home: string): Promise<GoalState | undefined> {
  return await new JsonStore<GoalState | undefined>(goalFile(home), undefined).load()
}

/**
 * 把目标格式化成文本。
 * @param goal - 目标。
 * @returns 多行摘要。
 */
function format(goal: GoalState): string {
  const lines = [`Goal: ${goal.objective}`]
  if (goal.steps.length === 0) {
    lines.push('(no steps)')
  } else {
    for (const [index, step] of goal.steps.entries()) {
      lines.push(`${index + 1}. [${step.done ? 'x' : ' '}] ${step.text}`)
    }
  }
  return lines.join('\n')
}

/**
 * 挂载目标工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - home 与时间来源。
 * @returns 移除这些工具的 disposer。
 */
export function mountGoalTools(ctx: Context, options: GoalToolOptions): () => void {
  const store = new JsonStore<GoalState | undefined>(goalFile(options.home), undefined)
  const now = options.now ?? Date.now
  const disposers: Array<() => void> = []

  const setTool: ToolDefinition = {
    name: 'goal_set',
    description: 'Replace the current goal and its step list.',
    parameters: {
      type: 'object',
      properties: {
        objective: { type: 'string', description: 'Goal statement.' },
        steps: { type: 'array', items: { type: 'string' }, description: 'Optional ordered steps.' },
      },
      required: ['objective'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.objective !== 'string' || value.objective.trim().length === 0) {
        throw new Error('"objective" must be a non-empty string')
      }
      const steps = Array.isArray(value.steps) ? value.steps : []
      if (steps.some((step) => typeof step !== 'string' || step.trim().length === 0)) {
        throw new Error('"steps" must contain non-empty strings')
      }
      const existing = await store.load()
      const state: GoalState = {
        objective: value.objective.trim(),
        steps: (steps as string[]).map((text) => ({ text: text.trim(), done: false })),
        createdAt: existing?.createdAt ?? now(),
        updatedAt: now(),
      }
      await store.save(state)
      return { content: format(state) }
    },
  }

  const statusTool: ToolDefinition = {
    name: 'goal_status',
    description: 'Show the current goal and step progress.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async (): Promise<ToolResult> => {
      const goal = await store.load()
      return { content: goal === undefined ? '(no goal)' : format(goal) }
    },
  }

  const stepTool: ToolDefinition = {
    name: 'goal_step',
    description: 'Mark a step done or not done by its 1-based index.',
    parameters: {
      type: 'object',
      properties: {
        index: { type: 'number', description: '1-based step index.' },
        done: { type: 'boolean', description: 'Whether the step is done; default true.' },
      },
      required: ['index'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      const index = value.index
      if (typeof index !== 'number' || !Number.isInteger(index)) {
        throw new Error('"index" must be an integer')
      }
      const goal = await store.load()
      if (goal === undefined) throw new Error('there is no current goal')
      if (index < 1 || index > goal.steps.length) {
        throw new Error(`"index" must be between 1 and ${goal.steps.length}`)
      }
      const steps = goal.steps.map((step, offset) => (
        offset === index - 1 ? { ...step, done: value.done !== false } : step
      ))
      const next: GoalState = { ...goal, steps, updatedAt: now() }
      await store.save(next)
      return { content: format(next) }
    },
  }

  const clearTool: ToolDefinition = {
    name: 'goal_clear',
    description: 'Clear the current goal.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async (): Promise<ToolResult> => {
      await unlink(goalFile(options.home)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      return { content: 'goal cleared' }
    },
  }

  for (const tool of [setTool, statusTool, stepTool, clearTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
