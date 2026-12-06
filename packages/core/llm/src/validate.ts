/**
 * LLM 层的通用校验谓词与请求错误构造：非空字符串、停止序列，以及带说明的
 * `LLM_INVALID_REQUEST`。
 *
 * 这里不放任何形状知识：正文块、请求、描述与配置的校验各自在自己的模块里，
 * 它们都从这里取谓词。形状词汇在 `types.ts`。
 *
 * @module @new-harness/llm/validate
 */

import { LlmError } from './types.ts'

/**
 * 抛出一个带说明的 `LLM_INVALID_REQUEST`。
 * @param reason - 说明，拼进错误消息。
 */
export function invalid(reason: string): never {
  throw new LlmError('LLM_INVALID_REQUEST', `invalid chat request: ${reason}`)
}

/**
 * 非空字符串（去掉首尾空白后仍非空）。
 * @param value - 待判定的值。
 * @returns 去掉首尾空白后仍非空的字符串为 true。
 */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 停止序列：非空数组，且每个元素都是非空字符串。
 * @param value - 待判定的值。
 * @returns 非空且每项都是非空字符串的数组为 true。
 */
export function isStopList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => isNonEmptyString(entry))
}
