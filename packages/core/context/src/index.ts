/**
 * Context service（`ctx.context`）：把 section、变量、历史消息、注入内容与
 * 工具 schema 按固定顺序组装成一份冻结的 `Assembly`。
 *
 * 这一层不发送请求、不读写 record、不定义消息类型：历史消息由 record 投影后
 * 传入；`agentId`/`recordId` 只是透传给来源与 hook 的标识，请求拼接与快照归
 * loop。注册项全部挂在本 service 的 fiber 上，随 context 释放。
 *
 * @module @new-harness/context
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import { userMessage } from '@new-harness/llm'
import type { LlmMessage, ToolSchema } from '@new-harness/llm'
import type {
  AssembleHook,
  Assembly,
  AssemblyDraft,
  AssemblyInput,
  ResolvedSection,
  Section,
  ToolSchemaSource,
} from './types.ts'

export * from './types.ts'

/** 一条变量注册：值，加上回滚时用来只摘掉自己那笔的令牌。 */
interface VariableEntry {
  readonly token: object
  readonly value: string
}

/** 同时带名称与排序值的注册项；section 与 hook 共用排序规则。 */
interface Ordered {
  readonly name: string
  readonly order?: number
}

/** `{{name}}` 插值占位；允许花括号内侧有空白。 */
const VARIABLE_PATTERN = /\{\{\s*([^{}\s]+)\s*\}\}/g

/**
 * 比较两个有序注册项。
 * @param left - 左侧注册项。
 * @param right - 右侧注册项。
 * @returns 负数表示 left 在前；先比 order，再比 name 的 code-unit 顺序。
 */
function compareOrdered(left: Ordered, right: Ordered): number {
  const byOrder = (left.order ?? 0) - (right.order ?? 0)
  if (byOrder !== 0) return byOrder
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
}

/**
 * 按变量表展开一个 section 的文本。
 * @param text - 原始文本。
 * @param variables - 本次生效的变量（注册表与入参合并后的结果）。
 * @param section - 该文本所属的 section 名，用于错误消息。
 * @returns 插值后的文本。
 */
function interpolate(
  text: string,
  variables: Readonly<Record<string, string>>,
  section: string,
): string {
  return text.replace(VARIABLE_PATTERN, (_match: string, name: string) => {
    if (Object.hasOwn(variables, name)) return variables[name]
    throw new Error(`section "${section}" references undefined variable "${name}"`)
  })
}

/**
 * 实发与回放共用的消息顺序。只在历史末条为用户提问时把注入放在它前面，
 * 工具结果收尾时在全部结果之后追加，保持调用与结果相邻。
 * @param history - 从 record 派生的消息。
 * @param injected - 本次请求实际注入的文本，按发送顺序排列。
 * @returns 新的消息数组，历史原序不变。
 */
export function assembleMessages(history: readonly LlmMessage[], injected: readonly string[]): LlmMessage[] {
  const messages = [...history]
  const at = messages.at(-1)?.role === 'user' ? messages.length - 1 : messages.length
  messages.splice(at, 0, ...injected.map(userMessage))
  return messages
}

/**
 * 把动态片段合成一条带来源标记的注入，随后排入历史并冻结一层。
 * @param draft - 所有 hook 处理完的草稿。
 * @param input - 本次组装的历史与调用方注入。
 * @returns 冻结的组装结果，来源持有的对象不受影响。
 */
function finishAssembly(draft: AssemblyDraft, input: AssemblyInput): Assembly {
  const injected = [...(input.injected ?? [])]
  if (draft.dynamic.length > 0) injected.unshift(`[Harness context]\n${draft.dynamic.join('\n')}`)
  const messages = assembleMessages(input.messages ?? [], injected)
  const sections = draft.sections.map((section) => Object.freeze({ ...section }))
  const tools = draft.tools.map((tool) => Object.freeze({ ...tool }))
  return Object.freeze({
    sections: Object.freeze(sections),
    system: draft.system,
    injected: Object.freeze(injected),
    messages: Object.freeze(messages.map((message) => Object.freeze({ ...message }))),
    tools: Object.freeze(tools),
    variables: Object.freeze({ ...draft.variables }),
  })
}

/**
 * 组装服务的注册表：持有有序 section、变量、工具 schema 来源与 hook，
 * 并把它们组装成 `Assembly`。
 *
 * 同名 section/source/hook 重复注册抛错；变量同名则覆盖（后注册者生效），
 * 撤销时只摘掉自己那笔，露出先前的值。
 */
export class ContextRegistry extends Service {
  private readonly sections = new Map<string, Section>()
  private readonly sources = new Map<string, ToolSchemaSource>()
  private readonly hooks = new Map<string, AssembleHook>()
  private readonly variables = new Map<string, VariableEntry[]>()

  /**
   * 在本 context 上提供 `context` service。
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'context')
  }

  /**
   * 注册一段 system 材料；注册随所属 fiber 释放。
   * @param section - section 名、可选 order 与文本。
   * @returns 撤销这次注册的 disposer；同名 section 可以重新注册。
   */
  registerSection(section: Section): () => void {
    return this.ctx.effect(() => {
      if (this.sections.has(section.name)) {
        throw new Error(`section "${section.name}" is already registered`)
      }
      this.sections.set(section.name, section)
      return () => {
        // 只删自己那笔：撤销旧 disposer 不应影响之后重新注册的同名 section。
        if (this.sections.get(section.name) === section) this.sections.delete(section.name)
      }
    }, `context.registerSection(${section.name})`)
  }

  /**
   * 注册一批工具 schema 的来源；组装时按注册顺序各调用一次。
   * @param source - 来源名与 `schemas()` 实现。
   * @returns 撤销这次注册的 disposer。
   */
  registerToolSchemas(source: ToolSchemaSource): () => void {
    return this.ctx.effect(() => {
      if (this.sources.has(source.name)) {
        throw new Error(`tool schema source "${source.name}" is already registered`)
      }
      this.sources.set(source.name, source)
      return () => {
        if (this.sources.get(source.name) === source) this.sources.delete(source.name)
      }
    }, `context.registerToolSchemas(${source.name})`)
  }

  /**
   * 注册一个组装 hook；每次组装按 order/name 依次调用。
   * @param hook - hook 名、可选 order 与 `apply()` 实现。
   * @returns 撤销这次注册的 disposer。
   */
  registerHook(hook: AssembleHook): () => void {
    return this.ctx.effect(() => {
      if (this.hooks.has(hook.name)) {
        throw new Error(`hook "${hook.name}" is already registered`)
      }
      this.hooks.set(hook.name, hook)
      return () => {
        if (this.hooks.get(hook.name) === hook) this.hooks.delete(hook.name)
      }
    }, `context.registerHook(${hook.name})`)
  }

  /**
   * 注册一个变量；同名变量后注册者生效，撤销后露出先前的值。
   * @param name - 变量名，也就是 `{{name}}` 里的名字。
   * @param value - 变量值；本层不解释它。
   * @returns 撤销这次注册的 disposer；只回滚自己写入的那一笔。
   */
  registerVariable(name: string, value: string): () => void {
    const token: object = {}
    return this.ctx.effect(() => {
      const stack = this.variables.get(name) ?? []
      stack.push({ token, value })
      this.variables.set(name, stack)
      return () => {
        const index = stack.findIndex((entry) => entry.token === token)
        if (index < 0) return
        stack.splice(index, 1)
        if (stack.length === 0 && this.variables.get(name) === stack) this.variables.delete(name)
      }
    }, `context.registerVariable(${name})`)
  }

  /**
   * 按当前注册表组装一份材料。
   *
   * 顺序：解析变量 → 排序并插值 section → 渲染 system → 拼接工具 schema
   * → 依次应用 hook → 合并动态信息与注入 → 排列消息 → 冻结。只依赖入参与注册表，
   * 不读 record、不调 llm。
   * @param input - 本次组装的入参。
   * @returns 冻结后的组装结果。
   */
  assemble(input: AssemblyInput): Assembly {
    const variables = this.variableTable(input)
    const sections = this.resolveSections(variables)
    const draft: AssemblyDraft = {
      sections,
      system: this.resolveSystem(sections),
      dynamic: [],
      tools: this.resolveTools(input),
      variables,
    }
    return finishAssembly(this.applyHooks(draft, input), input)
  }

  /**
   * 合并变量表：注册表顶层值打底，入参同名变量覆盖。
   * @param input - 本次组装的入参。
   * @returns 新的可写变量表；调用方可以继续合并。
   */
  private variableTable(input: AssemblyInput): Record<string, string> {
    const table: Record<string, string> = {}
    for (const [name, stack] of this.variables) {
      const top = stack[stack.length - 1]
      if (top !== undefined) table[name] = top.value
    }
    if (input.variables !== undefined) {
      for (const [name, value] of Object.entries(input.variables)) table[name] = value
    }
    return table
  }

  /**
   * 按 order/name 排序 section，并逐段插值。
   * @param variables - 本次生效的变量表。
   * @returns 已解析 order 与文本的 section，顺序即 system 里的顺序。
   */
  private resolveSections(variables: Readonly<Record<string, string>>): ResolvedSection[] {
    return [...this.sections.values()]
      .sort(compareOrdered)
      .map((section) => ({
        name: section.name,
        order: section.order ?? 0,
        text: interpolate(section.text, variables, section.name),
      }))
  }

  /**
   * 把 section 文本拼成 system。
   *
   * 没有 section 时返回空串；其余情况按顺序用 `\n\n` 连接。
   * @param sections - 已排好序的 section。
   * @returns system 文本。
   */
  private resolveSystem(sections: readonly ResolvedSection[]): string {
    return sections.map((section) => section.text).join('\n\n')
  }

  /**
   * 收集工具 schema：先放调用方直接给出的，再按来源注册顺序拼接；重名即抛错。
   * @param input - 本次组装的入参，原样交给每个来源。
   * @returns 拼接后的 schema 数组；来源抛出的错误原样上抛。
   */
  private resolveTools(input: AssemblyInput): ToolSchema[] {
    const tools: ToolSchema[] = []
    const origin = new Map<string, string>()
    for (const schema of input.tools ?? []) {
      if (origin.has(schema.name)) {
        throw new Error(`duplicate tool schema "${schema.name}" in the assemble input`)
      }
      origin.set(schema.name, 'input.tools')
      tools.push(schema)
    }
    for (const source of this.sources.values()) {
      for (const schema of source.schemas(input)) {
        const previous = origin.get(schema.name)
        if (previous !== undefined) {
          throw new Error(
            previous === source.name
              ? `duplicate tool schema "${schema.name}" in source "${source.name}"`
              : `duplicate tool schema "${schema.name}" from sources "${previous}" and "${source.name}"`,
          )
        }
        origin.set(schema.name, source.name)
        tools.push(schema)
      }
    }
    return tools
  }

  /**
   * 按 order/name 依次应用 hook；每个 hook 必须返回对象。
   * @param draft - 初始组装草稿。
   * @param input - 本次组装的入参，原样交给每个 hook。
   * @returns 最后一个 hook 交出的草稿。
   */
  private applyHooks(draft: AssemblyDraft, input: AssemblyInput): AssemblyDraft {
    let current = draft
    for (const hook of [...this.hooks.values()].sort(compareOrdered)) {
      const next: unknown = hook.apply(current, input)
      if (next === null || typeof next !== 'object') {
        throw new Error(`hook "${hook.name}" must return an assembly object`)
      }
      current = next as AssemblyDraft
    }
    return current
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `ContextRegistry` service 提供的组装注册表。 */
    context: ContextRegistry
  }
}

export default ContextRegistry
