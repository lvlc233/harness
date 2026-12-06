/**
 * team 工具：把多次 subagent activation 组合成并行执行。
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
  readonly id?: string
  readonly prompt: string
  readonly label?: string
  readonly model?: string
  readonly dependsOn: readonly string[]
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
  let withId = 0
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return undefined
    const task = item as Record<string, unknown>
    if (typeof task.prompt !== 'string' || task.prompt.length === 0) return undefined
    if (task.label !== undefined && typeof task.label !== 'string') return undefined
    if (task.model !== undefined && typeof task.model !== 'string') return undefined
    if (task.id !== undefined) {
      if (typeof task.id !== 'string' || task.id.length === 0) return undefined
      withId += 1
    }
    if (
      task.dependsOn !== undefined
      && (!Array.isArray(task.dependsOn) || task.dependsOn.some((id) => typeof id !== 'string' || id.length === 0))
    ) return undefined
    tasks.push({
      ...(task.id === undefined ? {} : { id: task.id as string }),
      prompt: task.prompt,
      ...(task.label === undefined ? {} : { label: task.label }),
      ...(task.model === undefined ? {} : { model: task.model }),
      dependsOn: (task.dependsOn ?? []) as readonly string[],
    })
  }
  if (withId !== 0 && withId !== tasks.length) return undefined
  const ids = new Set<string>()
  for (const task of tasks) {
    if (task.id === undefined) continue
    if (ids.has(task.id)) return undefined
    ids.add(task.id)
  }
  for (const task of tasks) {
    if (task.dependsOn.some((id) => !ids.has(id))) return undefined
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

/** 把错误压成一行。 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `team` 工具。 */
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
                id: { type: 'string' },
                prompt: { type: 'string' },
                label: { type: 'string' },
                model: { type: 'string' },
                dependsOn: { type: 'array', items: { type: 'string' } },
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
        if (tasks === undefined) return { content: 'team needs tasks with known dependencies', isError: true }
        const maxDepth = depthOf((input as Record<string, unknown>).maxDepth)
        if ((input as Record<string, unknown>).maxDepth !== undefined && maxDepth === undefined) {
          return { content: 'maxDepth must be a non-negative integer', isError: true }
        }
        const parent = context.agent
        if (parent === undefined) return { content: 'team has no calling agent', isError: true }
        const activations: SubagentActivation[] = []
        const contents = new Map<number, string>()
        const byId = new Map<string, string>()
        const done = new Set<string>()
        let remaining = tasks.map((_, index) => index)
        try {
          while (remaining.length > 0) {
            const ready = remaining.filter((index) => {
              const task = tasks[index]!
              return task.dependsOn.every((id) => done.has(id))
            })
            if (ready.length === 0) return { content: 'team has a dependency cycle', isError: true }
            const wave: SubagentActivation[] = []
            for (const index of ready) {
              const task = tasks[index]!
              const deps = task.dependsOn.map((id) => `[${id}] ${byId.get(id) ?? ''}`).join('\n')
              const prompt = deps.length === 0 ? task.prompt : `${task.prompt}\n\nDependency results:\n${deps}`
              wave.push(await ctx.subagents.startActivation({
                parent,
                prompt,
                ...(task.label === undefined ? {} : { label: task.label }),
                ...(task.model === undefined ? {} : { route: { model: task.model } }),
                ...(maxDepth === undefined ? {} : { maxDepth }),
              }))
            }
            activations.push(...wave)
            const outputs = await Promise.all(wave.map((activation) => activation.result))
            ready.forEach((index, position) => {
              const task = tasks[index]!
              const content = outputs[position]!.content
              contents.set(index, content)
              if (task.id !== undefined) byId.set(task.id, content)
              done.add(task.id ?? String(index))
            })
            remaining = remaining.filter((index) => !ready.includes(index))
          }
          return {
            content: tasks
              .map((_, index) => `[${index + 1}] ${contents.get(index) ?? ''}`)
              .join('\n'),
          }
        } catch (error) {
          return { content: `team failed: ${describe(error)}`, isError: true }
        } finally {
          await Promise.all(activations.map((activation) => activation.dispose()))
        }
      },
    })
  }
}

declare module 'cordis' {
  interface Context {
    /** `team` 工具服务。 */
    teamTools: TeamTools
  }
}

export default TeamTools
