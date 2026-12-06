/**
 * 作用域层的公共契约：`Scope` 把一个 Cordis fiber 的 context 与一个调用方
 * 标签绑在一起，身份与生命周期都由这条 fiber 决定。
 *
 * 本模块只声明形状，行为在 `index.ts`。
 *
 * @module @new-harness/scope/types
 */

import type { Context } from 'cordis'

/**
 * 一个作用域：身份是它的 fiber context，`key` 只是日志与错误里的标签。
 *
 * 域的生命周期就是 `ctx` 所属 fiber 的生命周期：在 `ctx` 上注册的 effect、
 * 监听与服务随该 fiber 一起销毁，父域销毁时 Cordis 级联销毁子域。销毁之后
 * `scopeOf(ctx)` 不再命中该域，在 `ctx` 上注册会以 `inactive context` 失败。
 */
export interface Scope {
  /** 标签：只用于日志与错误信息，不参与任何查找。 */
  readonly key: string
  /** 域本身：该 fiber 的 context，注册到它上面的一切随域销毁。 */
  readonly ctx: Context
}
