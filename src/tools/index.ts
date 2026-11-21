/**
 * 工具能力：注册表 + 执行管线。
 *
 * 注册表只认"声明 + 一次执行"；有哪些工具是装配的事。
 * 输入先校验，再把参数错误变成模型能纠正的结果，而不是抛给运行层。
 */
import type { Component, Context } from "cordis"
import type { ToolCall, ToolDefinition, ToolInput } from "./contract.ts"
import type { Scope } from "../scope/index.ts"
import { assertSupportedJsonSchema, validateJsonSchemaValue } from "./json-schema.ts"

export interface ToolContext {
  readonly signal?: AbortSignal
  readonly scope?: Scope
}

export interface Tool {
  readonly definition: ToolDefinition
  /** 单次执行的超时；不给就一直等到取消或完成。 */
  readonly timeoutMs?: number
  /** 面向模型的展示改写：排序、描述截断、模式切换都在这里，改的是清单不是执行。 */
  present?(definition: ToolDefinition): ToolDefinition
  execute(input: unknown, context: ToolContext): unknown | Promise<unknown>
}

export interface ToolResult {
  readonly call: ToolCall
  readonly value?: unknown
  readonly error?: string
}

/** 执行管线的钩子：在真正执行前后各看一眼，可以改写结果。 */
export interface ToolHook {
  before?(call: ToolCall, context: ToolContext): void | Promise<void>
  after?(result: ToolResult, context: ToolContext): ToolResult | Promise<ToolResult>
}

export interface ToolRegistryOptions {
  /** 文本结果超过这个长度就截断；默认 64k 字符。 */
  readonly maxResultChars?: number
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>()
  private readonly hooks: ToolHook[] = []
  private readonly maxResultChars: number

  constructor(options: ToolRegistryOptions = {}) {
    this.maxResultChars = options.maxResultChars ?? 64_000
  }

  use(hook: ToolHook): () => boolean {
    this.hooks.push(hook)
    return () => {
      const index = this.hooks.indexOf(hook)
      if (index < 0) return false
      this.hooks.splice(index, 1)
      return true
    }
  }

  declare(tool: Tool): () => boolean {
    const name = tool.definition.name
    if (this.tools.has(name)) throw new Error(`工具已注册：${name}`)
    if (tool.definition.input.kind === "json") assertSupportedJsonSchema(tool.definition.input.schema)
    this.tools.set(name, tool)
    return () => this.tools.delete(name)
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  list(scope?: Scope): readonly ToolDefinition[] {
    return [...this.tools.values()]
      .filter(tool => visible(tool, scope))
      .map(tool => tool.present?.(tool.definition) ?? tool.definition)
  }

  async call(call: ToolCall, context: ToolContext = {}): Promise<ToolResult> {
    const tool = this.tools.get(call.name)
    if (!tool) return { call, error: `没有这个工具：${call.name}` }
    if (call.inputError) return { call, error: call.inputError }
    const invalid = validateToolInput(tool.definition.input, call.input)
    if (invalid) return { call, error: invalid }
    for (const hook of this.hooks) await hook.before?.(call, context)
    let result: ToolResult
    try {
      result = { call, value: this.clamp(await this.execute(tool, call.input, context)) }
    } catch (error) {
      result = { call, error: error instanceof Error ? error.message : String(error) }
    }
    for (const hook of this.hooks) result = await hook.after?.(result, context) ?? result
    return result
  }

  private async execute(tool: Tool, input: unknown, context: ToolContext): Promise<unknown> {
    if (!tool.timeoutMs) return tool.execute(input, context)
    let timer: NodeJS.Timeout | undefined
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`工具超时：${tool.definition.name}（${tool.timeoutMs}ms）`)),
        tool.timeoutMs,
      )
    })
    try {
      return await Promise.race([Promise.resolve(tool.execute(input, context)), expiry])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private clamp(value: unknown): unknown {
    if (typeof value !== "string" || value.length <= this.maxResultChars) return value
    return `${value.slice(0, this.maxResultChars)}\n…（结果已截断，原长 ${value.length} 字符）`
  }
}

function visible(tool: Tool, scope?: Scope): boolean {
  const owner = (tool as Tool & { scope?: Scope }).scope
  if (!owner || !scope) return true
  return owner === scope || isAncestor(owner, scope)
}

function isAncestor(ancestor: Scope, scope: Scope): boolean {
  let cursor: Scope | null = scope
  while (cursor) {
    if (cursor === ancestor) return true
    cursor = cursor.parent
  }
  return false
}

/** 按声明的子集校验输入；参数错误变成模型能纠正的文字。 */
export function validateToolInput(definition: ToolInput, input: unknown): string | undefined {
  if (definition.kind === "text") {
    return typeof input === "string" ? undefined : "这个工具只接受一段文本"
  }
  const violations = validateJsonSchemaValue(definition.schema, input)
  return violations.length === 0 ? undefined : violations.join("；")
}

export function toolsPlugin(options: ToolRegistryOptions = {}): Component {
  return {
    name: "tools",
    apply(ctx: Context) {
      ctx.reflect.provide("tools", new ToolRegistry(options))
    },
  }
}

declare module "cordis" {
  interface Context {
    tools?: ToolRegistry
  }
}

