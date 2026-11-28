/**
 * 作用域原语：`createScope()` 用一个空 Cordis 组件开一个子 fiber，把通过
 * `scope.ctx` 注册的监听、effect 与服务收进这个子域；销毁子域即销毁这些注册。
 *
 * 另提供 `ScopeRegistry`（`ctx.scopes`）：按 key 登记作用域、创建子域、查询与
 * 活动检测。两者都不引入自己的调度：销毁、级联与生命周期都交给 Cordis fiber，
 * 这里只记账活动注册并维护 ctx/key 到作用域的索引。契约形状在 `types.ts`。
 *
 * @module @new-harness/scope
 */

import { Service } from 'cordis'
import type { Context, Fiber } from 'cordis'
import type { Scope } from './types.ts'

export * from './types.ts'

/** 存活作用域的 ctx 索引；销毁时摘除，因此查询只命中还在的作用域。 */
const scopes = new WeakMap<Context, Scope>()

/** `Scope` 的实现：一个 fiber、一份活动注册计数，加上销毁状态。 */
class ScopeImpl implements Scope {
  /** 调用方给的标识，用于日志与排查。 */
  readonly key: string
  /** 该作用域 fiber 的 context。 */
  readonly ctx: Context
  /** 父作用域；根作用域为 undefined。 */
  readonly parent: Scope | undefined

  #fiber: Fiber
  #count = 0
  #disposed = false
  #disposePromise: Promise<void> | undefined

  /**
   * @param key - 调用方标识。
   * @param fiber - 为这个作用域新建的 fiber。
   * @param parent - 父作用域；根作用域为 undefined。
   */
  constructor(key: string, fiber: Fiber, parent: Scope | undefined) {
    this.key = key
    this.#fiber = fiber
    this.ctx = fiber.ctx
    this.parent = parent
    scopes.set(this.ctx, this)
    // 自身 fiber 卸载时同步状态：父域 dispose 引发的级联销毁会走到这里。
    fiber.ctx.effect(() => () => this.#markDisposed(), `scope:${key}`)
  }

  get active(): boolean {
    return !this.#disposed && this.#count > 0
  }

  get disposed(): boolean {
    return this.#disposed
  }

  child(key: string): Scope {
    return createScope(this.ctx, key)
  }

  track(): () => void {
    if (this.#disposed) throw new Error(`scope "${this.key}" has been disposed`)
    this.#count += 1
    let released = false
    return () => {
      // 重复调用只减一次，避免调用方重复清理把计数带成负数。
      if (released) return
      released = true
      this.#count -= 1
    }
  }

  dispose(): Promise<void> {
    this.#disposePromise ??= this.#disposeInner()
    return this.#disposePromise
  }

  async #disposeInner(): Promise<void> {
    // 先摘索引：销毁开始后，新查询不应再命中这个作用域。
    this.#markDisposed()
    await this.#fiber.dispose()
  }

  /** 标记已销毁并摘除索引；自身 dispose 与父域级联都会调用，幂等。 */
  #markDisposed(): void {
    if (this.#disposed) return
    this.#disposed = true
    scopes.delete(this.ctx)
  }
}

/**
 * 在给定 context 下创建一个作用域。
 * @param ctx - 父 context；作用域 fiber 挂在它下面。
 * @param key - 调用方标识。
 * @returns 新的作用域；fiber 名为 `scope:<key>`。
 */
export function createScope(ctx: Context, key: string): Scope {
  // 空组件只提供 fiber 身份，不注册任何东西。
  const fiber = ctx.use({ name: `scope:${key}`, apply() {} })
  return new ScopeImpl(key, fiber, scopeOf(ctx))
}

/**
 * 查询某个 context 是否属于某个作用域。
 * @param ctx - 待查询的 context。
 * @returns 最近的所属作用域；不在任何作用域里、或所属作用域已销毁时为 undefined。
 */
export function scopeOf(ctx: Context): Scope | undefined {
  let fiber = ctx.fiber
  while (true) {
    // isolate/shadow 这类派生 context 与所属 fiber 共享同一个作用域。
    const scope = scopes.get(fiber.ctx)
    if (scope !== undefined) return scope
    const parent = fiber.parent
    // 根 fiber 的父 context 就是它自己，走到这里说明已经到顶。
    if (parent.fiber === fiber) return undefined
    fiber = parent.fiber
  }
}

/**
 * 把一个作用域登记进索引，并在它销毁时自动摘除。
 * @param index - 注册表的 key 索引。
 * @param scope - 新创建的作用域。
 * @returns 同一个作用域。
 */
function registerScope(index: Map<string, Scope>, scope: Scope): Scope {
  if (index.has(scope.key)) {
    // 交给调用方处置刚创建的子域，避免留下未登记的 fiber。
    void scope.dispose()
    throw new Error(`scope "${scope.key}" is already registered`)
  }
  index.set(scope.key, scope)
  scope.ctx.effect(() => () => {
    // 只删自己那笔，避免 key 被复用后旧作用域误删新作用域。
    if (index.get(scope.key) === scope) index.delete(scope.key)
  }, `scopes.register(${scope.key})`)
  return scope
}

/**
 * 挂载为 `ctx.scopes` 的作用域注册表。
 *
 * 每个登记的 key 在注册表内唯一；子域默认挂在根作用域下，也可以显式指定
 * `parent`。作用域销毁（自身或父域级联）后自动从注册表移除。
 */
export class ScopeRegistry extends Service {
  /** 按 key 索引的存活作用域。 */
  private readonly index = new Map<string, Scope>()

  /** 根作用域；首次访问时创建。 */
  private rootScope: Scope | undefined

  /**
   * 在本 context 上提供 `scopes` service。
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'scopes')
  }

  /**
   * 根作用域；服务卸载时随 fiber 一起销毁。
   * @returns 注册表的根作用域。
   */
  root(): Scope {
    if (this.rootScope === undefined || this.rootScope.disposed) {
      this.rootScope = registerScope(this.index, createScope(this.ctx, 'root'))
    }
    return this.rootScope
  }

  /**
   * 创建一个子域并登记。
   * @param key - 子域 key，注册表内唯一。
   * @param parent - 父作用域；默认根作用域。
   * @returns 新作用域。
   */
  create(key: string, parent?: Scope): Scope {
    return registerScope(this.index, (parent ?? this.root()).child(key))
  }

  /**
   * 把一个已经存在的作用域登记进注册表。
   * @param scope - 已创建的作用域。
   * @returns 同一个作用域。
   */
  adopt(scope: Scope): Scope {
    return registerScope(this.index, scope)
  }

  /**
   * 按 key 查找存活的作用域。
   * @param key - 创建时使用的 key。
   * @returns 作用域；不存在或已销毁时为 undefined。
   */
  get(key: string): Scope | undefined {
    return this.index.get(key)
  }

  /**
   * 是否存在该 key 的存活作用域。
   * @param key - 创建时使用的 key。
   * @returns 存在时为 true。
   */
  has(key: string): boolean {
    return this.index.has(key)
  }

  /**
   * 全部存活作用域，按 key 升序。
   * @returns 只读数组。
   */
  list(): readonly Scope[] {
    return Object.freeze([...this.index.values()].sort((left, right) => (
      left.key < right.key ? -1 : left.key > right.key ? 1 : 0
    )))
  }

  /**
   * 当前有活动注册的作用域，按 key 升序。
   * @returns 只读数组。
   */
  active(): readonly Scope[] {
    return Object.freeze(this.list().filter((scope) => scope.active))
  }

  /**
   * 某个作用域的直接子域，按 key 升序。
   * @param parent - 父作用域。
   * @returns 只读数组。
   */
  childrenOf(parent: Scope): readonly Scope[] {
    return Object.freeze(this.list().filter((scope) => scope.parent === parent))
  }
}

/**
 * 分层注册表：一层全局，加上按 scope key 的覆盖层。
 *
 * 读取时先取全局，再用该 scope 的层覆盖；没有父子链，调用方自己决定 key。
 * 注册返回 disposer，只删除自己那笔。
 */
export class ScopedLayers<T> {
  private readonly global = new Map<string, T>()
  private readonly layers = new Map<string, Map<string, T>>()

  /**
   * 注册一项。
   * @param scope - scope key；省略表示全局层。
   * @param name - 名称。
   * @param value - 值。
   * @returns 移除该项的 disposer。
   */
  insert(scope: string | undefined, name: string, value: T): () => void {
    const target = scope === undefined ? this.global : this.layer(scope)
    if (target.has(name)) throw new Error(`"${name}" is already registered in ${scope === undefined ? 'the global layer' : `scope "${scope}"`}`)
    target.set(name, value)
    return () => {
      if (target.get(name) === value) target.delete(name)
    }
  }

  /**
   * 读取一项。
   * @param scope - scope key；省略表示全局层。
   * @param name - 名称。
   * @returns 值；没有时为 undefined。
   */
  get(scope: string | undefined, name: string): T | undefined {
    return this.getFor(scope === undefined ? [] : [scope], name)
  }

  /**
   * 沿 scope 链读取一项。
   * @param scopes - 从远到近的 scope key。
   * @param name - 名称。
   * @returns 值；没有时为 undefined。
   */
  getFor(scopes: readonly string[], name: string): T | undefined {
    for (let index = scopes.length - 1; index >= 0; index -= 1) {
      const value = this.layers.get(scopes[index]!)?.get(name)
      if (value !== undefined) return value
    }
    return this.global.get(name)
  }

  /**
   * 读取合并视图。
   * @param scope - scope key；省略表示全局层。
   * @returns 名称到值的数组，scope 层覆盖全局。
   */
  entries(scope: string | undefined): readonly [string, T][] {
    return this.entriesFor(scope === undefined ? [] : [scope])
  }

  /**
   * 沿 scope 链读取合并视图。
   * @param scopes - 从远到近的 scope key。
   * @returns 名称到值的数组。
   */
  entriesFor(scopes: readonly string[]): readonly [string, T][] {
    const merged = new Map(this.global)
    for (const scope of scopes) {
      for (const [name, value] of this.layers.get(scope) ?? []) merged.set(name, value)
    }
    return Object.freeze([...merged.entries()])
  }

  /**
   * 取或建一个 scope 层。
   * @param scope - scope key。
   * @returns 该层的 map。
   */
  private layer(scope: string): Map<string, T> {
    let layer = this.layers.get(scope)
    if (layer === undefined) {
      layer = new Map()
      this.layers.set(scope, layer)
    }
    return layer
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `ScopeRegistry` service 提供的作用域注册表。 */
    scopes: ScopeRegistry
  }
}

export default ScopeRegistry
