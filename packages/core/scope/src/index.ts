/**
 * 作用域原语：`createScope()` 用一个空 Cordis 组件开一条子 fiber，并把这个
 * fiber 的 context 当作域本身。域里注册的监听、effect 与服务随 fiber 销毁，
 * 父域销毁时 Cordis 级联销毁子域；本包不另建调度。
 *
 * 另外两件事：`chainOf()` 沿 fiber 树给出“近 → 远”的域链，`ScopedLayers`
 * 用这条链解析“全局层 + 各域覆盖层”的注册；`scopeTarget()` 把域链包装成
 * 事件派发载体，让一次派发只到达派发域的祖先与自身。契约形状在 `types.ts`。
 *
 * @module @new-harness/scope
 */

import { Context } from 'cordis'
import type { Fiber } from 'cordis'
import type { Scope } from './types.ts'

export * from './types.ts'

/**
 * 已登记作用域的索引，键是作用域 fiber 自己的 `ctx`。
 *
 * 派生的 context（`extend()`、`isolate()`、`shadow`）与所属 fiber 共享同一个
 * `fiber.ctx`，所以用这个键查询时它们命中的是同一个作用域。
 */
const scopes = new WeakMap<Context, Scope>()

/**
 * 在给定 context 下创建一个作用域。
 * @param ctx - 父 context；作用域 fiber 挂在它下面，级联销毁从这里出发。
 * @param key - 标签，只用于日志与错误信息。
 * @returns 冻结的作用域对象；其 fiber 名为 `scope:<key>`。
 */
export function createScope(ctx: Context, key: string): Scope {
  // 空组件只提供 fiber 身份，不注册任何东西。
  const fiber = ctx.use({ name: `scope:${key}`, apply() {} })
  const scope: Scope = Object.freeze({ key, ctx: fiber.ctx })
  scopes.set(scope.ctx, scope)
  // 域销毁时摘除索引：显式销毁与父域级联都走到这里，查询随即不再命中。
  scope.ctx.effect(() => () => {
    scopes.delete(scope.ctx)
  }, `scope:${key}`)
  return scope
}

/**
 * 查询一个 context 所属的作用域。
 * @param ctx - 待查询的 context；派生 context 与所属 fiber 共享作用域。
 * @returns 沿 fiber 树最近的已登记作用域；不在任何存活域里时为 undefined。
 */
export function scopeOf(ctx: Context): Scope | undefined {
  let fiber: Fiber = ctx.fiber
  while (true) {
    const scope = scopes.get(fiber.ctx)
    if (scope !== undefined) return scope
    // 根 fiber 的父 context 指向它自己，走到这里说明已经到顶。
    if (fiber.parent.fiber === fiber) return undefined
    fiber = fiber.parent.fiber
  }
}

/**
 * 取一个作用域的祖先链。
 * @param scope - 链的起点，必须是一个存活的作用域。
 * @returns 从近到远的域，含自身，冻结；末项是 fiber 树最外层的作用域。
 */
export function chainOf(scope: Scope): readonly Scope[] {
  const chain: Scope[] = []
  let fiber: Fiber = scope.ctx.fiber
  while (true) {
    const found = scopes.get(fiber.ctx)
    if (found !== undefined) chain.push(found)
    if (fiber.parent.fiber === fiber) return Object.freeze(chain)
    fiber = fiber.parent.fiber
  }
}

/**
 * 分层注册表：一层全局，加上按作用域覆盖的域层。
 *
 * 域层以 `Scope` 对象为键，不用字符串标签；读取时沿 `chainOf()` 从近到远
 * 查，都没有再查全局层。注册与撤销都由一个 `owner` context 的 effect 拥有，
 * 域销毁时整层删除。
 */
export class ScopedLayers<T> {
  /** 全局层：所有域共享，位于链的末端。 */
  private readonly global = new Map<string, T>()
  /** 域层：键是作用域对象本身。 */
  private readonly layers = new Map<Scope, Map<string, T>>()

  /**
   * 在目标层里注册一项。
   * @param scope - 目标域；undefined 表示全局层。
   * @param owner - 拥有这次注册的 context，owner 销毁时该项随之撤销。
   * @param name - 层内名称；同一层内不许重名。
   * @param value - 值。
   * @returns 撤销该项的 disposer；重复调用只有第一次生效。
   */
  insert(scope: Scope | undefined, owner: Context, name: string, value: T): () => void {
    const existing = scope === undefined ? this.global : this.layers.get(scope)
    if (existing?.has(name) === true) {
      const where = scope === undefined ? 'the global layer' : `scope "${scope.key}"`
      throw new Error(`"${name}" is already registered in ${where}`)
    }
    return owner.effect(() => {
      const target = scope === undefined ? this.global : this.layer(scope)
      target.set(name, value)
      return () => {
        // 只删自己那笔；别人同名覆盖（理论上不可能）时不动。
        if (target.get(name) !== value) return
        target.delete(name)
        // 层空了才删除域层，且必须还是同一个 Map 实例。
        if (scope !== undefined && target.size === 0 && this.layers.get(scope) === target) {
          this.layers.delete(scope)
        }
      }
    }, `scope:insert(${name})`)
  }

  /**
   * 沿域链读取一项。
   * @param scope - 起始域；undefined 表示只查全局层。
   * @param name - 名称。
   * @returns 最近的命中值；都没有时为 undefined。
   */
  get(scope: Scope | undefined, name: string): T | undefined {
    if (scope !== undefined) {
      for (const each of chainOf(scope)) {
        const layer = this.layers.get(each)
        if (layer?.has(name) === true) return layer.get(name)
      }
    }
    return this.global.get(name)
  }

  /**
   * 读取合并视图：先全局，再按域链从远到近覆盖。
   * @param scope - 起始域；undefined 表示只有全局层。
   * @returns 冻结的名称到值数组，同名项是近层覆盖远层后的值。
   */
  entries(scope: Scope | undefined): readonly [string, T][] {
    const merged = new Map(this.global)
    if (scope !== undefined) {
      // 远层先写、近层后写，近层才能覆盖远层。
      for (const each of [...chainOf(scope)].reverse()) {
        for (const [name, value] of this.layers.get(each) ?? []) merged.set(name, value)
      }
    }
    return Object.freeze([...merged.entries()])
  }

  /**
   * 读取一个域自己的那一层，不含继承。
   * @param scope - 要读取的域。
   * @returns 该域层的只读视图；该域还没有注册项时为 undefined。
   */
  own(scope: Scope): ReadonlyMap<string, T> | undefined {
    return this.layers.get(scope)
  }

  /**
   * 取或建一个域层。
   * @param scope - 域层的所有者。
   * @returns 该域的层。
   */
  private layer(scope: Scope): Map<string, T> {
    const known = this.layers.get(scope)
    if (known !== undefined) return known
    const layer = new Map<string, T>()
    // 域销毁时整层删除。已销毁的域会在这里抛 inactive context，不吞。
    scope.ctx.effect(() => () => {
      if (this.layers.get(scope) === layer) this.layers.delete(scope)
    }, `scope:layer(${scope.key})`)
    this.layers.set(scope, layer)
    return layer
  }
}

/**
 * 把一个作用域包装成事件派发的 thisArg。
 * @param scope - 派发方所在的域。
 * @returns 实现了 `[Context.filter]` 的对象：只放行无域监听者与 `chainOf(scope)` 里的域。
 */
export function scopeTarget(scope: Scope): object {
  return {
    [Context.filter](listenerCtx: Context): boolean {
      const listenerScope = scopeOf(listenerCtx)
      // 无域监听者看得到全部派发。
      if (listenerScope === undefined) return true
      // 只有派发域的祖先与自身放行，兄弟与后代都拒绝。
      return chainOf(scope).includes(listenerScope)
    },
  }
}
