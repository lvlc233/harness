/**
 * Scope 注册表：把作用域按 key 收进一个可查询、可枚举的注册表，提供子域创建、
 * 查找与活动检测。
 *
 * 注册表本身不引入调度：作用域仍是 Cordis fiber，销毁仍由 fiber 级联。这里只
 * 维护 key 索引，并在作用域销毁时自动摘除。
 *
 * @module @new-harness/scope/registry
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import { createScope } from './index.ts'
import type { Scope } from './types.ts'

/**
 * 挂载为 `ctx.scopes` 的作用域注册表。
 *
 * 每个注册的 key 在注册表内唯一；子域默认挂在根作用域下，也可以显式指定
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
      this.rootScope = this.#register(createScope(this.ctx, 'root'))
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
    const scope = (parent ?? this.root()).child(key)
    return this.#register(scope)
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

  /**
   * 登记一个作用域，并在它销毁时自动摘除。
   * @param scope - 新创建的作用域。
   * @returns 同一个作用域。
   */
  private #register(scope: Scope): Scope {
    if (this.index.has(scope.key)) {
      // 交给调用方处置刚创建的子域，避免留下未登记的 fiber。
      void scope.dispose()
      throw new Error(`scope "${scope.key}" is already registered`)
    }
    this.index.set(scope.key, scope)
    scope.ctx.effect(() => () => {
      // 只删自己那笔，避免 key 被复用后旧作用域误删新作用域。
      if (this.index.get(scope.key) === scope) this.index.delete(scope.key)
    }, `scopes.register(${scope.key})`)
    return scope
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `ScopeRegistry` service 提供的作用域注册表。 */
    scopes: ScopeRegistry
  }
}

export default ScopeRegistry
