/**
 * 作用域原语：`createScope()` 用一个空 Cordis 组件开一个子 fiber，把通过
 * `scope.ctx` 注册的监听、effect 与服务收进这个子域；销毁子域即销毁这些注册。
 *
 * 本模块不引入自己的调度：销毁、级联与生命周期都交给 Cordis fiber，这里只
 * 记账 `track()` 的活动注册并维护 ctx 到作用域的索引。契约形状在 `types.ts`。
 *
 * @module @new-harness/scope
 */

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
