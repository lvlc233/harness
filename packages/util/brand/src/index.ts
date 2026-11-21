/**
 * 名义类型工具：让结构相同的字符串或数字在类型上不可互换。
 * 比较、打印、序列化仍按底层原语行为；运行时不产生任何包装。
 *
 * 本模块不拥有任何具体领域值，也不保存运行时状态。品牌只存在于类型层，
 * 所以同一份代码被安装多份时，产出的值仍然互通。
 *
 * @module @new-harness/brand
 */

declare const BRAND: unique symbol

/** 带编译期品牌 `B` 的字符串。 */
export type Branded<B extends string> = string & { readonly [BRAND]: B }

/** 带编译期品牌 `B` 的数字。 */
export type BrandedNumber<B extends string> = number & { readonly [BRAND]: B }

/**
 * 给字符串打上编译期品牌，值本身不变。
 * @param value - 领域拥有者交给品牌的字符串，或已经带品牌的值。
 * @returns 同一个字符串，带上请求的品牌类型。
 */
export function brandString<T extends Branded<string>>(value: string | T): T {
  return value as T
}

/**
 * 给数字打上编译期品牌，值本身不变。
 * @param value - 领域拥有者交给品牌的数字，或已经带品牌的值。
 * @returns 同一个数字，带上请求的品牌类型。
 */
export function brandNumber<T extends BrandedNumber<string>>(value: number | T): T {
  return value as T
}
