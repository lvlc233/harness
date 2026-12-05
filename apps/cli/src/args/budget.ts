/**
 * CLI 的会话 token 预算合成：`--max-total-tokens` 必填，分项可选。
 *
 * 只做形状合成与校验，不做任何百分比/换算；语义（会话累计）由 loop 与 README
 * 负责。分项上限必须配合 total：没有 total 的预算在会话头里不合法。
 *
 * @module @new-harness/cli/args/budget
 */

import type { SessionBudget } from '@new-harness/base'

/**
 * 把三个 flag 合成一份预算。
 * @param maxTotalTokens - `--max-total-tokens` 的值。
 * @param maxInputTokens - `--max-input-tokens` 的值。
 * @param maxOutputTokens - `--max-output-tokens` 的值。
 * @returns 合成后的预算；三个 flag 都没给时为 undefined。
 */
export function readTokenBudget(
  maxTotalTokens: number | undefined,
  maxInputTokens: number | undefined,
  maxOutputTokens: number | undefined,
): SessionBudget | undefined {
  if (maxTotalTokens === undefined) {
    if (maxInputTokens !== undefined || maxOutputTokens !== undefined) {
      throw new Error('--max-input-tokens/--max-output-tokens require --max-total-tokens')
    }
    return undefined
  }
  return Object.freeze({
    maxTotalTokens,
    ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  })
}

/**
 * 读一个正整数 flag 值。
 * @param raw - 原始字符串。
 * @param flag - flag 名，只用于报错。
 * @returns 正整数。
 */
export function readTokenFlag(raw: string, flag: string): number {
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${flag} must be a positive integer`)
  return value
}
