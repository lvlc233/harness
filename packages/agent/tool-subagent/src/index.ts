/**
 * 面向模型的 `delegate` 工具：把一次调用变成一次 subagent activation。
 *
 * 工具本身不持有关系；它从执行上下文的 `caller` 找到调用方 agent 的
 * handle，交给 `ctx.subagents` 启动子执行，等结果后释放。调用方身份由
 * agent loop 在 `tools.execute` 时填入。
 *
 * @module @new-harness/tool-subagent
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { ToolResult } from '@new-harness/tools'
import type { SubagentActivation } from '@new-harness/subagent'

/** `delegate` 的输入。 */
interface DelegateInput {
  readonly prompt: string
  readonly label?: string
  readonly provider?: string
  readonly model?: string
  /** 子 agent 的 Agent 模式 id；省略时用 provider 的 defaultMode。 */
  readonly mode?: string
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
  if (value.model !== undefined && typeof value.model !== 'string') return undefined
  if (value.mode !== undefined && (typeof value.mode !== 'string' || value.mode.length === 0)) return undefined
  return {
    prompt: value.prompt,
    ...(value.label === undefined ? {} : { label: value.label }),
    ...(value.provider === undefined ? {} : { provider: value.provider }),
    ...(value.model === undefined ? {} : { model: value.model }),
    ...(value.mode === undefined ? {} : { mode: value.mode }),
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

  /** 可继续会话的子 agent activation。 */
  private readonly active = new Map<string, SubagentActivation>()

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'subagentDelegate')
    ctx.effect(() => () => {
      for (const activation of this.active.values()) void activation.dispose()
      this.active.clear()
    }, 'tool-subagent.active')
    ctx.tools.declare({
      name: 'delegate',
      description: 'Delegate a task to a child agent and return its final answer.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The task for the child agent.' },
          label: { type: 'string', description: 'Optional short label for this child.' },
          provider: { type: 'string', description: 'Optional subagent provider name.' },
          model: { type: 'string', description: 'Optional model override for the child.' },
          mode: { type: 'string', description: 'Optional agent mode id for the child (builtin or <home>/modes/<id>.md).' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      execute: async (input, context): Promise<ToolResult> => {
        const parsed = parseInput(input)
        if (parsed === undefined) {
          return { content: 'delegate requires a non-empty string prompt', isError: true }
        }
        const parent = context.agent
        if (parent === undefined) {
          return { content: 'delegate has no calling agent', isError: true }
        }
        if (ctx.agents.get(parent.id) !== parent) {
          return { content: `calling agent "${parent.id}" is not live`, isError: true }
        }
        let activation
        try {
          activation = await ctx.subagents.startActivation({
            parent,
            prompt: parsed.prompt,
            ...(parsed.label === undefined ? {} : { label: parsed.label }),
            ...(parsed.provider === undefined ? {} : { provider: parsed.provider }),
            ...(parsed.model === undefined ? {} : { route: { model: parsed.model } }),
            ...(parsed.mode === undefined ? {} : { mode: parsed.mode }),
            ...(parent.sessionId === undefined ? {} : { parentSessionId: parent.sessionId }),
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
    ctx.tools.declare({
      name: 'subagent_start',
      description: 'Start a child agent that can receive more turns; returns its childId and first reply.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string' },
          label: { type: 'string' },
          model: { type: 'string' },
          mode: { type: 'string', description: 'Optional agent mode id for the child.' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      execute: async (input, context): Promise<ToolResult> => {
        const parsed = parseInput(input)
        if (parsed === undefined) return { content: 'subagent_start needs a non-empty prompt', isError: true }
        const parent = context.agent
        if (parent === undefined) return { content: 'subagent_start has no calling agent', isError: true }
        let activation
        try {
          activation = await ctx.subagents.startActivation({
            parent,
            prompt: parsed.prompt,
            ...(parsed.label === undefined ? {} : { label: parsed.label }),
            ...(parsed.model === undefined ? {} : { route: { model: parsed.model } }),
            ...(parsed.mode === undefined ? {} : { mode: parsed.mode }),
            ...(parent.sessionId === undefined ? {} : { parentSessionId: parent.sessionId }),
          })
          const result = await activation.result
          this.active.set(String(activation.childId), activation)
          return { content: `childId=${String(activation.childId)}\n${result.content}` }
        } catch (error) {
          await activation?.dispose()
          return { content: `subagent_start failed: ${describe(error)}`, isError: true }
        }
      },
    })
    ctx.tools.declare({
      name: 'subagent_send',
      description: 'Send another turn to a child started by subagent_start.',
      parameters: {
        type: 'object',
        properties: { childId: { type: 'string' }, content: { type: 'string' } },
        required: ['childId', 'content'],
        additionalProperties: false,
      },
      execute: async (input): Promise<ToolResult> => {
        if (typeof input !== 'object' || input === null) return { content: 'input must be an object', isError: true }
        const value = input as Record<string, unknown>
        if (typeof value.childId !== 'string' || typeof value.content !== 'string') {
          return { content: 'subagent_send needs childId and content strings', isError: true }
        }
        const activation = this.active.get(value.childId)
        if (activation === undefined) return { content: `unknown child "${value.childId}"`, isError: true }
        try {
          return { content: (await activation.sendAndWait(value.content)).content }
        } catch (error) {
          return { content: `subagent_send failed: ${describe(error)}`, isError: true }
        }
      },
    })
    ctx.tools.declare({
      name: 'subagent_stop',
      description: 'Stop a child started by subagent_start.',
      parameters: {
        type: 'object',
        properties: { childId: { type: 'string' } },
        required: ['childId'],
        additionalProperties: false,
      },
      execute: async (input): Promise<ToolResult> => {
        if (typeof input !== 'object' || input === null) return { content: 'input must be an object', isError: true }
        const childId = (input as Record<string, unknown>).childId
        if (typeof childId !== 'string') return { content: 'subagent_stop needs childId', isError: true }
        const activation = this.active.get(childId)
        if (activation === undefined) return { content: `unknown child "${childId}"`, isError: true }
        this.active.delete(childId)
        await activation.dispose()
        return { content: `stopped ${childId}` }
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
