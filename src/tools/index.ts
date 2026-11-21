/**
 * 工具能力：注册表 + 执行管线。
 *
 * 注册表只认"声明 + 一次执行"；有哪些工具是装配的事。
 * 输入先校验，再把参数错误变成模型能纠正的结果，而不是抛给运行层。
 */
import type { Component, Context } from "cordis"
import type { ToolCall, ToolDefinition } from "./contract.ts"
import type { Scope } from "../scope/index.ts"

export interface ToolContext {
  readonly signal?: AbortSignal
  readonly scope?: Scope
}

export interface Tool {
  readonly definition: ToolDefinition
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

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>()
  private readonly hooks: ToolHook[] = []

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
    this.tools.set(name, tool)
    return () => this.tools.delete(name)
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  list(scope?: Scope): readonly ToolDefinition[] {
    return [...this.tools.values()]
      .filter(tool => visible(tool, scope))
      .map(tool => tool.definition)
  }

  async call(call: ToolCall, context: ToolContext = {}): Promise<ToolResult> {
    const tool = this.tools.get(call.name)
    if (!tool) return { call, error: `没有这个工具：${call.name}` }
    if (call.inputError) return { call, error: call.inputError }
    const invalid = validateInput(tool.definition.input, call.input)
    if (invalid) return { call, error: invalid }
    for (const hook of this.hooks) await hook.before?.(call, context)
    let result: ToolResult
    try {
      result = { call, value: await tool.execute(call.input, context) }
    } catch (error) {
      result = { call, error: error instanceof Error ? error.message : String(error) }
    }
    for (const hook of this.hooks) result = await hook.after?.(result, context) ?? result
    return result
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

/** 只查必填和顶层类型：结构由工具自己再校验。 */
export function validateInput(definition: { kind: "json" | "text"; schema?: Record<string, unknown> }, input: unknown): string | undefined {
  if (definition.kind === "text") {
    return typeof input === "string" ? undefined : "这个工具只接受一段文本"
  }
  const schema = definition.schema ?? {}
  const type = schema["type"]
  if (type === "object") {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return "参数必须是对象"
    const required = Array.isArray(schema["required"]) ? (schema["required"] as string[]) : []
    for (const key of required) {
      if (!(key in (input as Record<string, unknown>))) return `缺少必填参数：${key}`
    }
    return undefined
  }
  if (type === "string") return typeof input === "string" ? undefined : "参数必须是字符串"
  if (type === "number") return typeof input === "number" ? undefined : "参数必须是数字"
  return undefined
}

export function toolsPlugin(): Component {
  return {
    name: "tools",
    apply(ctx: Context) {
      ctx.reflect.provide("tools", new ToolRegistry())
    },
  }
}

declare module "cordis" {
  interface Context {
    tools?: ToolRegistry
  }
}

export function toolsOf(ctx: Context): ToolRegistry | undefined {
  return ctx.tools
}
