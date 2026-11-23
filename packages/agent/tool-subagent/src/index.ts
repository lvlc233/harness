/**
 * 面向模型的 `delegate` 工具：把一次调用变成一次 subagent activation。
 *
 * 工具本身不持有关系；它从执行上下文的 `caller` 找到调用方 agent 的
 * handle，交给 `ctx.subagents` 启动子执行，等结果后释放。调用方身份由
 * agent loop 在 `tools.execute` 时填入。
 *
 * @module @new-harness/tool-subagent
 */

import { brandString } from '@new-harness/brand'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { AgentId } from '@new-harness/agent'
import type { ToolResult } from '@new-harness/tools'

/** `delegate` 的输入。 */
interface DelegateInput {
  readonly prompt: string
  readonly label?: string
  readonly provider?: string
}

/**
 * 解析并校验工具输入。
 * @param input - 模型给的值。
 * @returns 规范化后的输入；非法时为 undefined。
 */
function parseInput(input: unknown): DelegateInput | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const value = input as Record<string, unknown>
  if (typeof value.prompt !== 'string' || value.prompt.length === 0) return undefined
  if (value.label !== undefined && typeof value.label !== 'string') return undefined
  if (value.provider !== undefined && typeof value.provider !== 'string') return undefined
  return {
    prompt: value.prompt,
    ...(value.label === undefined ? {} : { label: value.label }),
    ...(value.provider === undefined ? {} : { provider: value.provider }),
  }
}

/**
 * 把错误压成一行，交给模型。
 * @param error - 捕获到的错误。
 * @returns 描述文本。
 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 挂载为 `ctx.subagentDelegate` 的委派工具。 */
export class SubagentDelegateTool extends Service {
  /** 依赖 agent 注册表、subagent 运行时与工具注册表。 */
  static inject = ['agents', 'subagents', 'tools']

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'subagentDelegate')
    ctx.tools.declare({
      name: 'delegate',
      description: 'Delegate a task to a child agent and return its final answer.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The task for the child agent.' },
          label: { type: 'string', description: 'Optional short label for this child.' },
          provider: { type: 'string', description: 'Optional subagent provider name.' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      execute: async (input, context): Promise<ToolResult> => {
        const parsed = parseInput(input)
        if (parsed === undefined) {
          return { content: 'delegate requires a non-empty string prompt', isError: true }
        }
        if (context.caller === undefined || context.caller.length === 0) {
          return { content: 'delegate has no calling agent', isError: true }
        }
        const parent = ctx.agents.handle(brandString<AgentId>(context.caller))
        if (parent === undefined) {
          return { content: `calling agent "${context.caller}" is not live`, isError: true }
        }
        let activation
        try {
          activation = await ctx.subagents.startActivation({
            parent,
            prompt: parsed.prompt,
            ...(parsed.label === undefined ? {} : { label: parsed.label }),
            ...(parsed.provider === undefined ? {} : { provider: parsed.provider }),
          })
        } catch (error) {
          return { content: `delegate failed: ${describe(error)}`, isError: true }
        }
        const onAbort = (): void => {
          try {
            activation.interrupt()
          } catch {
            // 已释放的 activation 不需要再中断。
          }
        }
        context.signal.addEventListener('abort', onAbort, { once: true })
        try {
          const result = await activation.result
          return { content: result.content }
        } catch (error) {
          return { content: `subagent failed: ${describe(error)}`, isError: true }
        } finally {
          context.signal.removeEventListener('abort', onAbort)
          await activation.dispose()
        }
      },
    })
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `SubagentDelegateTool` service 提供的委派工具。 */
    subagentDelegate: SubagentDelegateTool
  }
}

export default SubagentDelegateTool
