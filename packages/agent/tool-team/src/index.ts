/**
 * team / workflow 工具：把多次 subagent activation 组合成并行或串行执行。
 *
 * 工具只负责编排；每个子 agent 的创建、继承与释放仍由 `ctx.subagents` 与
 * provider 负责。调用方 agent 从工具执行上下文取得。
 *
 * @module @new-harness/tool-team
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { ToolResult } from '@new-harness/tools'
import type { SubagentActivation } from '@new-harness/subagent'

/** 解析后的 team 任务。 */
interface TeamTask {
  readonly prompt: string
  readonly label?: string
  readonly model?: string
}

/**
 * 解析 team 输入。
 * @param input - 模型给的值。
 * @returns 任务数组；非法时为 undefined。
 */
function parseTeam(input: unknown): readonly TeamTask[] | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const value = (input as Record<string, unknown>).tasks
  if (!Array.isArray(value) || value.length === 0) return undefined
  const tasks: TeamTask[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return undefined
    const task = item as Record<string, unknown>
    if (typeof task.prompt !== 'string' || task.prompt.length === 0) return undefined
    if (task.label !== undefined && typeof task.label !== 'string') return undefined
    if (task.model !== undefined && typeof task.model !== 'string') return undefined
    tasks.push({
      prompt: task.prompt,
      ...(task.label === undefined ? {} : { label: task.label }),
      ...(task.model === undefined ? {} : { model: task.model }),
    })
  }
  return tasks
}

/**
 * 读取并校验可选的 maxDepth。
 * @param value - 输入值。
 * @returns 合法整数或 undefined。
 */
function depthOf(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return undefined
  return value
}

/**
 * 解析 workflow 输入。
 * @param input - 模型给的值。
 * @returns 步骤数组；非法时为 undefined。
 */
function parseWorkflow(input: unknown): { steps: readonly string[]; carry: boolean; maxDepth?: number } | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const value = input as Record<string, unknown>
  const steps = value.steps
  if (!Array.isArray(steps) || steps.length === 0) return undefined
  if (steps.some((step) => typeof step !== 'string' || step.length === 0)) return undefined
  if (value.carry !== undefined && typeof value.carry !== 'boolean') return undefined
  const maxDepth = depthOf(value.maxDepth)
  if (value.maxDepth !== undefined && maxDepth === undefined) return undefined
  return {
    steps: steps as string[],
    carry: value.carry === true,
    ...(maxDepth === undefined ? {} : { maxDepth }),
  }
}

/** 把错误压成一行。 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `team` 与 `workflow` 两个工具。 */
export class TeamTools extends Service {
  /** 依赖 subagent 运行时与工具注册表。 */
  static inject = ['subagents', 'tools']

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'teamTools')
    ctx.tools.declare({
      name: 'team',
      description: 'Run several child agents in parallel and return their results.',
      parameters: {
        type: 'object',
        properties: {
          maxDepth: { type: 'number', description: 'Maximum subagent depth.' },
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                prompt: { type: 'string' },
                label: { type: 'string' },
                model: { type: 'string' },
              },
              required: ['prompt'],
            },
          },
        },
        required: ['tasks'],
        additionalProperties: false,
      },
      execute: async (input, context): Promise<ToolResult> => {
        const tasks = parseTeam(input)
        if (tasks === undefined) return { content: 'team needs a non-empty tasks array', isError: true }
        const maxDepth = depthOf((input as Record<string, unknown>).maxDepth)
        if ((input as Record<string, unknown>).maxDepth !== undefined && maxDepth === undefined) {
          return { content: 'maxDepth must be a non-negative integer', isError: true }
        }
        const parent = context.agent
        if (parent === undefined) return { content: 'team has no calling agent', isError: true }
        const activations: SubagentActivation[] = []
        try {
          for (const task of tasks) {
            activations.push(await ctx.subagents.startActivation({
              parent,
              prompt: task.prompt,
              ...(task.label === undefined ? {} : { label: task.label }),
              ...(task.model === undefined ? {} : { route: { model: task.model } }),
              ...(maxDepth === undefined ? {} : { maxDepth }),
            }))
          }
          const results = await Promise.all(activations.map((activation) => activation.result))
          return {
            content: results.map((result, index) => `[${index + 1}] ${result.content}`).join('\n'),
          }
        } catch (error) {
          return { content: `team failed: ${describe(error)}`, isError: true }
        } finally {
          await Promise.all(activations.map((activation) => activation.dispose()))
        }
      },
    })
    ctx.tools.declare({
      name: 'workflow',
      description: 'Run delegated steps sequentially and return their results.',
      parameters: {
        type: 'object',
        properties: {
          steps: { type: 'array', items: { type: 'string' } },
          carry: { type: 'boolean', description: 'Append the previous result to the next step.' },
          maxDepth: { type: 'number', description: 'Maximum subagent depth.' },
        },
        required: ['steps'],
        additionalProperties: false,
      },
      execute: async (input, context): Promise<ToolResult> => {
        const workflow = parseWorkflow(input)
        if (workflow === undefined) return { content: 'workflow needs a non-empty steps array', isError: true }
        const parent = context.agent
        if (parent === undefined) return { content: 'workflow has no calling agent', isError: true }
        const results: string[] = []
        try {
          for (const step of workflow.steps) {
            const prompt = workflow.carry && results.length > 0
              ? `${step}\n\nPrevious result:\n${results[results.length - 1]}`
              : step
            const activation = await ctx.subagents.startActivation({
              parent,
              prompt,
              ...(workflow.maxDepth === undefined ? {} : { maxDepth: workflow.maxDepth }),
            })
            try {
              results.push((await activation.result).content)
            } finally {
              await activation.dispose()
            }
          }
          return { content: results.map((result, index) => `[${index + 1}] ${result}`).join('\n') }
        } catch (error) {
          return { content: `workflow failed: ${describe(error)}`, isError: true }
        }
      },
    })
  }
}

declare module 'cordis' {
  interface Context {
    /** `team` / `workflow` 工具服务。 */
    teamTools: TeamTools
  }
}

export default TeamTools
