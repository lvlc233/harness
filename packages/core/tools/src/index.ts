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
import { ScopedLayers } from '@new-harness/scope'
import type {
  DeclareOptions,
  ToolRestriction,
  ExecuteOptions,
  ToolCallResult,
  ToolDefinition,
  ToolExecution,
  ToolGuard,
  ToolResultBlock,
} from './types.ts'
import type { ImageAttachmentRef } from '@new-harness/attachment'
import { IMAGE_MEDIA_TYPES } from '@new-harness/attachment'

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

/**
 * 把单个 scope 或 scope 链规范化为数组。
 * @param scope - 单个 key 或链。
 * @returns 从远到近的 key 数组。
 */
function scopesOf(scope: string | readonly string[] | undefined): readonly string[] {
  if (scope === undefined) return []
  return typeof scope === 'string' ? [scope] : scope
}

/**
 * 校验工具返回的附件引用是否具备最小形状。
 *
 * 工具应当返回已经存好的引用；这里只挡明显笔误（缺字段、负数、非法 sha256），
 * 不读附件存储、也不把内联 base64 当合法图片。
 * @param value - 候选引用。
 * @returns 收窄后的引用；形状不合法时为 undefined。
 */
function resultImageRef(value: unknown): ImageAttachmentRef | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const ref = value as Record<string, unknown>
  const id = ref.id
  const mediaType = ref.mediaType
  const size = ref.size
  const sha256 = ref.sha256
  if (typeof id !== 'string' || id === '') return undefined
  const media = IMAGE_MEDIA_TYPES.find((entry) => entry === mediaType)
  if (media === undefined) return undefined
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) return undefined
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return undefined
  const name = ref.name
  if (name !== undefined && typeof name !== 'string') return undefined
  const width = ref.width
  const height = ref.height
  const sized = (Number.isInteger(width) && (width as number) > 0)
    && (Number.isInteger(height) && (height as number) > 0)
  const hasSize = width !== undefined || height !== undefined
  return Object.freeze({
    id,
    mediaType: media,
    size,
    sha256,
    ...(name === undefined ? {} : { name }),
    ...(hasSize && sized ? { width: width as number, height: height as number } : {}),
  })
}

/**
 * 校验并冻结工具返回的内容块。
 *
 * 纯文本结果（没有 blocks）返回空对象；形状不合法返回 `error`，由执行器把它
 * 转成失败结果，而不是把不可信的块写进 record。
 * @param value - `ToolResult.blocks` 的原始值。
 * @returns 规范化后的块，或错误说明；两者恰有其一。
 */
function resultBlocks(value: unknown): {
  readonly blocks?: readonly ToolResultBlock[]
  readonly error?: string
} {
  if (value === undefined) return {}
  if (!Array.isArray(value) || value.length === 0) {
    return { error: 'blocks must be a non-empty array' }
  }
  const blocks: ToolResultBlock[] = []
  for (const [index, block] of value.entries()) {
    if (block === null || typeof block !== 'object') {
      return { error: `blocks[${index}] must be an object` }
    }
    const candidate = block as Record<string, unknown>
    if (candidate.type === 'text') {
      if (typeof candidate.text !== 'string') {
        return { error: `blocks[${index}].text must be a string` }
      }
      blocks.push(Object.freeze({ type: 'text', text: candidate.text }))
      continue
    }
    if (candidate.type === 'image') {
      const attachment = resultImageRef(candidate.attachment)
      if (attachment === undefined) {
        return {
          error: `blocks[${index}].attachment must be an existing attachment reference `
            + '(id, mediaType, size, sha256), not inline image bytes',
        }
      }
      blocks.push(Object.freeze({ type: 'image', attachment }))
      continue
    }
    return { error: `blocks[${index}].type must be "text" or "image"` }
  }
  return { blocks: Object.freeze(blocks) }
}

/**
 * 挂载为 `ctx.tools` 的工具声明与执行服务。
 *
 * 声明可标记为 deferred：这类工具默认不进 `schemas()`，由 `activate()`
 * 显式放出。deferred 标记与激活都按工具名记在注册表上，跨 scope 生效。
 */
export class ToolRegistry extends Service {
  private readonly layers = new ScopedLayers<ToolDefinition>()
  private readonly restrictions = new Map<string, ToolRestriction[]>()
  private readonly guards: ToolGuard[] = []
  /** 按名字汇总的声明计数：name → 声明数与其中 deferred 的声明数；插入顺序即声明顺序。 */
  private readonly declarations = new Map<string, { count: number; deferred: number }>()
  /** 注册表级激活栈：name → 当前激活层数。 */
  private readonly activations = new Map<string, number>()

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
   *
   * `options.deferred` 为 true 时，该工具默认不出现在 `schemas()` 里，
   * 直到有人 `activate()` 它；执行路径不受影响。deferred 标记按工具名
   * 记在注册表上，与 scope 无关。
   * @param definition - 工具名、说明、参数声明与执行函数。
   * @param options - 可选的 scope key 与 deferred 标记。
   * @returns 移除该声明的 disposer。
   */
  declare(definition: ToolDefinition, options: DeclareOptions = {}): () => void {
    const name = definition.name
    const stored = Object.freeze({ ...definition })
    let remove: () => void
    try {
      remove = this.layers.insert(options.scope, name, stored)
    } catch {
      throw new Error(`tool "${name}" is already declared`)
    }
    const entry = this.declarations.get(name) ?? { count: 0, deferred: 0 }
    entry.count += 1
    if (options.deferred === true) entry.deferred += 1
    this.declarations.set(name, entry)
    let released = false
    return this.ctx.effect(() => () => {
      // 同一个声明只清理一次：旧 disposer 在同名工具被重新声明后再调用，
      // 不能把新登记的计数带走。
      if (released) return
      released = true
      remove()
      const current = this.declarations.get(name)
      if (current === undefined) return
      current.count -= 1
      if (options.deferred === true) current.deferred -= 1
      if (current.count <= 0) {
        this.declarations.delete(name)
        // 声明没了，激活层也没有意义；重新声明时从零开始。
        this.activations.delete(name)
      }
    }, `tools.declare(${name})`)
  }

  /**
   * 激活一个 deferred 工具，让它进入 `schemas()`。
   *
   * 激活是注册表级的：一次激活对所有 scope 的 `schemas()` 都生效，没有
   * per-session 或 per-agent 的隔离。每次调用压一层，返回的 disposer 只
   * 撤自己那一层；对同一工具激活两次，撤掉一层后它仍然可见。激活挂在
   * 调用方 fiber 上，fiber 释放时自动撤掉这一层，因此子 context 的激活
   * 不会泄漏到父 context。未知工具名抛 `unknown tool "<name>"`。
   * @param name - 工具名；必须已被声明过。
   * @returns 撤销这一层激活的 disposer；重复调用只撤一次。
   */
  activate(name: string): () => void {
    if (!this.declarations.has(name)) {
      throw new Error(`unknown tool "${name}"`)
    }
    this.activations.set(name, (this.activations.get(name) ?? 0) + 1)
    let released = false
    return this.ctx.effect(() => () => {
      if (released) return
      released = true
      const depth = (this.activations.get(name) ?? 0) - 1
      if (depth <= 0) this.activations.delete(name)
      else this.activations.set(name, depth)
    }, `tools.activate(${name})`)
  }

  /**
   * 当前已声明但未激活的 deferred 工具名。
   * @returns 按声明顺序排列的冻结数组。
   */
  listDeferred(): readonly string[] {
    const names: string[] = []
    for (const [name, entry] of this.declarations) {
      if (entry.deferred === 0) continue
      if ((this.activations.get(name) ?? 0) > 0) continue
      names.push(name)
    }
    return Object.freeze(names)
  }

  /**
   * 限制某个 scope 对全局工具的可见性。
   * @param scope - scope key。
   * @param restriction - allow/deny 规则。
   * @returns 移除该限制的 disposer。
   */
  restrict(scope: string, restriction: ToolRestriction): () => void {
    if (restriction.allow === undefined && restriction.deny === undefined) {
      throw new Error('restrict() needs allow and/or deny')
    }
    const list = this.restrictions.get(scope) ?? []
    list.push(restriction)
    this.restrictions.set(scope, list)
    return () => {
      const current = this.restrictions.get(scope)
      if (current === undefined) return
      const index = current.indexOf(restriction)
      if (index >= 0) current.splice(index, 1)
      if (current.length === 0) this.restrictions.delete(scope)
    }
  }

  /**
   * 某个 scope 当前是否可见某个工具。
   * @param scope - scope key；省略表示全局。
   * @param name - 工具名。
   * @returns 是否可见。
   */
  private allows(scopes: readonly string[], name: string): boolean {
    for (const scope of scopes) for (const restriction of this.restrictions.get(scope) ?? []) {
      if (restriction.allow !== undefined && !restriction.allow.includes(name)) return false
      if (restriction.deny?.includes(name) === true) return false
    }
    return true
  }

  /**
   * 该工具名当前是否应出现在 schema 表面：deferred 工具只在激活期间可见。
   * @param name - 工具名。
   * @returns 应出现在 `schemas()` 里时为 true。
   */
  private isVisible(name: string): boolean {
    const entry = this.declarations.get(name)
    if (entry === undefined || entry.deferred === 0) return true
    return (this.activations.get(name) ?? 0) > 0
  }

  /**
   * 已声明工具的 schema，按声明顺序；可选过滤器只保留指定 schema。
   *
   * deferred 且未激活的工具不在结果里；restrict 仍然在可见工具上生效。
   * @param filter - 返回 false 的工具不进入结果。
   * @param scope - 解析时使用的 scope key；省略只看全局。
   * @returns 只含 name/description/parameters 的 schema 数组。
   */
  schemas(filter?: (tool: ToolSchema) => boolean, scope?: string | readonly string[]): readonly ToolSchema[] {
    const scopes = scopesOf(scope)
    const schemas = this.layers.entriesFor(scopes)
      .filter(([name]) => this.isVisible(name))
      .filter(([name]) => this.allows(scopes, name))
      .map(([, tool]) => Object.freeze({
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
   * 工具抛错都会转成 `isError` 结果，整批仍然返回。`onStart` 在每个调用真正
   * 开始前 await（未知工具、坏参数与被 guard 拦下的调用不算开始），它抛错时
   * 整批执行失败。
   * @param calls - 模型给出的调用列表。
   * @param options - 取消信号、并发上限与开始回调。
   * @returns 按输入顺序排列的结果。
   */
  async execute(calls: readonly ToolCall[], options: ExecuteOptions = {}): Promise<ToolExecution> {
    const max = options.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL
    if (!Number.isInteger(max) || max <= 0) {
      throw new Error('maxParallelToolCalls must be a positive integer')
    }
    const signal = options.signal
    const guards = this.guards
    const results: ToolCallResult[] = new Array(calls.length)
    let next = 0

    const runOne = async (call: ToolCall): Promise<ToolCallResult> => {
      const scopes = scopesOf(options.scopes ?? options.scope)
      const tool = this.layers.getFor(scopes, call.name)
      if (tool === undefined) {
        return { callId: call.callId, name: call.name, content: `unknown tool "${call.name}"`, isError: true }
      }
      if (!this.allows(scopes, call.name)) {
        return { callId: call.callId, name: call.name, content: `tool "${call.name}" is not available in this scope`, isError: true }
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
      const guardContext = {
      signal: signal ?? new AbortController().signal,
      ...(options.agent === undefined ? {} : { agent: options.agent }),
    }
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
      // 到这里调用确实要开始了：参数、scope 与 guards 都已通过。onStart 在
      // tool.execute() 之前 await，回调里的落盘失败或抛错直接让该批执行失败，
      // 不执行这个调用；没有 onStart 时保持原有的同步起跑时序。
      if (options.onStart !== undefined) {
        await options.onStart(call)
        // 回调期间可能被取消：此时工具还没开始，不再执行它。
        if (signal?.aborted === true) throw signal.reason ?? new Error('tool execution aborted')
      }
      try {
        const result = await tool.execute(input, guardContext)
        // 工具可以返回图片：形状不合法时转成失败结果，不把不可信的块写进 record。
        const blocks = resultBlocks(result.blocks)
        if (blocks.error !== undefined) {
          return {
            callId: call.callId,
            name: call.name,
            content: `tool "${call.name}" returned invalid blocks: ${blocks.error}`,
            isError: true,
          }
        }
        return {
          callId: call.callId,
          name: call.name,
          content: result.content,
          isError: result.isError === true,
          ...(blocks.blocks === undefined ? {} : { blocks: blocks.blocks }),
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

/**
 * 绑定到固定 scope 的工具视图；挂在 agent.ctx 上，声明/读取/执行都自动带该 scope。
 */
export class ScopedTools {
  private readonly root: ToolRegistry
  private readonly scope: string
  private readonly parents: readonly string[]

  /**
   * @param root - 根工具注册表。
   * @param scope - 固定 scope key，通常是 agent id。
   * @param parents - 从远到近的父 scope key。
   */
  constructor(root: ToolRegistry, scope: string, parents: readonly string[] = []) {
    this.root = root
    this.scope = scope
    this.parents = parents
  }

  /**
   * 声明一个 scoped 工具。
   * @param definition - 工具声明。
   * @returns 移除该声明的 disposer。
   */
  declare(definition: ToolDefinition): () => void {
    return this.root.declare(definition, { scope: this.scope })
  }

  /**
   * 限制该 scope 的全局工具可见性。
   * @param restriction - allow/deny 规则。
   * @returns 移除该限制的 disposer。
   */
  restrict(restriction: ToolRestriction): () => void {
    return this.root.restrict(this.scope, restriction)
  }

  /**
   * 该 scope 可见的工具 schema。
   * @param filter - 可选过滤。
   * @returns schema 数组。
   */
  schemas(filter?: (tool: ToolSchema) => boolean): readonly ToolSchema[] {
    return this.root.schemas(filter, [...this.parents, this.scope])
  }

  /**
   * 在该 scope 下执行调用。
   * @param calls - 工具调用。
   * @param options - 取消与并发选项。
   * @returns 执行结果。
   */
  execute(calls: readonly ToolCall[], options: ExecuteOptions = {}): Promise<ToolExecution> {
    return this.root.execute(calls, { ...options, scopes: [...this.parents, this.scope] })
  }
}

declare module '@new-harness/agent' {
  interface Agent {
    /** agent 的 scoped 工具视图；由 harness setup 挂上。 */
    readonly scopedTools?: ScopedTools
  }
}