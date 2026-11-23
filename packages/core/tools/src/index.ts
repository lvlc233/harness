/**
 * tools service（`ctx.tools`）：工具声明注册表，以及有界并发的执行器。
 *
 * 注册与执行都不认识 agent、record 或 loop：调用方给声明，执行方给调用
 * 列表，结果按原顺序返回。单个工具失败被收成 `isError` 结果，不炸整批。
 *
 * @module @new-harness/tools
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { ToolCall, ToolSchema } from '@new-harness/llm'
import type {
  ExecuteOptions,
  ToolCallResult,
  ToolDefinition,
  ToolExecution,
  ToolGuard,
} from './types.ts'

export * from './types.ts'

/** 未显式给出并发上限时使用的默认值。 */
const DEFAULT_MAX_PARALLEL = 10

/**
 * 把任意错误压成一行可读文本。
 * @param error - 捕获到的错误。
 * @returns 错误消息或字符串化结果。
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 挂载为 `ctx.tools` 的工具声明与执行服务。 */
export class ToolRegistry extends Service {
  private readonly tools = new Map<string, ToolDefinition>()
  private readonly guards: ToolGuard[] = []

  /**
   * 注册一个执行前守卫。守卫按注册顺序运行，第一个返回结果的中断整批中的该调用。
   * @param guard - 守卫函数。
   * @returns 移除该守卫的 disposer。
   */
  use(guard: ToolGuard): () => void {
    return this.ctx.effect(() => {
      this.guards.push(guard)
      return () => {
        const index = this.guards.lastIndexOf(guard)
        if (index >= 0) this.guards.splice(index, 1)
      }
    }, 'tools.use(guard)')
  }

  /**
   * 在本 context 上提供 `tools` service。
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  /**
   * 声明一个工具；声明随调用方 fiber 释放。
   * @param definition - 工具名、说明、参数声明与执行函数。
   * @returns 移除该声明的 disposer。
   */
  declare(definition: ToolDefinition): () => void {
    const name = definition.name
    if (this.tools.has(name)) throw new Error(`tool "${name}" is already declared`)
    const stored = Object.freeze({ ...definition })
    this.tools.set(name, stored)
    return this.ctx.effect(() => () => {
      // 只删自己那笔，避免同名重声明后被旧 disposer 误删。
      if (this.tools.get(name) === stored) this.tools.delete(name)
    }, `tools.declare(${name})`)
  }

  /**
   * 已声明工具的 schema，按声明顺序；可选过滤器只保留指定 schema。
   * @param filter - 返回 false 的工具不进入结果。
   * @returns 只含 name/description/parameters 的 schema 数组。
   */
  schemas(filter?: (tool: ToolSchema) => boolean): readonly ToolSchema[] {
    const schemas = [...this.tools.values()].map((tool) => Object.freeze({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }))
    return Object.freeze(filter === undefined ? schemas : schemas.filter(filter))
  }

  /**
   * 执行一批工具调用，结果与输入顺序一一对应。
   *
   * 并发上限由 `maxParallelToolCalls` 控制；未知工具、参数 JSON 解析失败、
   * 工具抛错都会转成 `isError` 结果，整批仍然返回。
   * @param calls - 模型给出的调用列表。
   * @param options - 取消信号与并发上限。
   * @returns 按输入顺序排列的结果。
   */
  async execute(calls: readonly ToolCall[], options: ExecuteOptions = {}): Promise<ToolExecution> {
    const max = options.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL
    if (!Number.isInteger(max) || max <= 0) {
      throw new Error('maxParallelToolCalls must be a positive integer')
    }
    const signal = options.signal
    const tools = this.tools
    const guards = this.guards
    const results: ToolCallResult[] = new Array(calls.length)
    let next = 0

    const runOne = async (call: ToolCall): Promise<ToolCallResult> => {
      const tool = tools.get(call.name)
      if (tool === undefined) {
        return { callId: call.callId, name: call.name, content: `unknown tool "${call.name}"`, isError: true }
      }
      let input: unknown
      try {
        input = JSON.parse(call.arguments === '' ? '{}' : call.arguments) as unknown
      } catch (error) {
        return {
          callId: call.callId,
          name: call.name,
          content: `invalid JSON arguments for tool "${call.name}": ${describeError(error)}`,
          isError: true,
        }
      }
      const guardContext = { signal: signal ?? new AbortController().signal }
      for (const guard of guards) {
        try {
          const blocked = guard(call, guardContext)
          if (blocked !== undefined) {
            return {
              callId: call.callId,
              name: call.name,
              content: blocked.content,
              isError: blocked.isError !== false,
            }
          }
        } catch (error) {
          return {
            callId: call.callId,
            name: call.name,
            content: `tool "${call.name}" blocked: ${describeError(error)}`,
            isError: true,
          }
        }
      }
      try {
        const result = await tool.execute(input, guardContext)
        return {
          callId: call.callId,
          name: call.name,
          content: result.content,
          isError: result.isError === true,
        }
      } catch (error) {
        return {
          callId: call.callId,
          name: call.name,
          content: `tool "${call.name}" failed: ${describeError(error)}`,
          isError: true,
        }
      }
    }

    const worker = async (): Promise<void> => {
      for (;;) {
        if (signal?.aborted === true) throw signal.reason ?? new Error('tool execution aborted')
        const index = next
        if (index >= calls.length) return
        next += 1
        results[index] = await runOne(calls[index] as ToolCall)
      }
    }

    const workers = Math.min(max, calls.length)
    await Promise.all(Array.from({ length: workers }, () => worker()))
    return { results }
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `ToolRegistry` service 提供的工具注册表。 */
    tools: ToolRegistry
  }
}

export default ToolRegistry
