/**
 * 作用域层的公共契约：一个 `Scope` 把一组注册（监听、effect、服务）收进独立的
 * Cordis fiber，并随该 fiber 一起销毁。
 *
 * 本模块只声明形状，不拥有任何行为；实现与工厂函数在 `index.ts`。
 *
 * @module @new-harness/scope/types
 */

import type { Context } from 'cordis'

/**
 * 一个作用域；它的 ctx 是一个独立 Cordis fiber 的 context。
 *
 * 同一棵作用域树的嵌套关系与 Cordis fiber 树一致：父域销毁时，子域的 fiber
 * 由 Cordis 级联销毁，子域随之进入已销毁状态。销毁之后 `scopeOf(scope.ctx)`
 * 不再命中该作用域。
 */
export interface Scope {
  /** 调用方给的标识，用于日志与排查。 */
  readonly key: string
  /** 属于该子域的 context：通过它注册的一切随子域销毁。 */
  readonly ctx: Context
  /** 父作用域；根作用域为 undefined。 */
  readonly parent: Scope | undefined
  /** 是否有未销毁的注册（由 track() 记账）。 */
  readonly active: boolean
  /** 是否已销毁。 */
  readonly disposed: boolean
  /**
   * 在自身之下创建嵌套子域。
   * @param key - 子域的调用方标识。
   * @returns 挂在该作用域 fiber 下的新作用域。
   */
  child(key: string): Scope
  /**
   * 记一笔该作用域名下的活动注册；返回的 disposer 减一笔。
   * 计数归零且未销毁时 active 变 false。
   * @returns 释放这一笔注册的 disposer；重复调用只减一次。
   */
  track(): () => void
  /**
   * 销毁该作用域及其全部嵌套子域；幂等。
   * @returns 在 fiber 与级联子域拆除完成后 fulfilled。
   */
  dispose(): Promise<void>
}
