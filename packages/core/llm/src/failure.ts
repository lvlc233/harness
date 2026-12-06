/**
 * LLM provider 失败的翻译：把 provider 抛出的错误、取消信号与缺失终止事件
 * 折算成 `LLM_PROVIDER_FAILED` 错误或 `error` / `aborted` 终止事件。
 *
 * 只做翻译，不重试、不切换链位：策略在注册表里。形状词汇在 `types.ts`。
 *
 * @module @new-harness/llm/failure
 */

import { LlmError, LlmProviderError } from './types.ts'
import type { ModelRoute, StreamEvent } from './types.ts'

/**
 * 把 provider 抛出的任意错误包成 `LLM_PROVIDER_FAILED`，保留原始说明与失败码。
 * @param route - 本次调用的 route，用于消息里的 provider 名。
 * @param error - provider 抛出的错误。
 * @returns 带 `PROVIDER_ERROR` 分类码的 `LlmError`。
 */
export function providerFailure(route: ModelRoute, error: unknown): LlmError {
  const detail = error instanceof Error ? error.message : String(error)
  return new LlmError(
    'LLM_PROVIDER_FAILED',
    `provider "${route.provider}" failed: ${detail}`,
    { code: 'PROVIDER_ERROR', message: detail },
  )
}

/**
 * 错误是否来自取消：信号已中止，或错误本身是 AbortError。
 * @param error - provider 抛出的错误。
 * @param signal - 调用方的取消信号；可能不存在。
 * @returns 属于取消时为 true。
 */
export function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) return true
  return error instanceof Error && error.name === 'AbortError'
}

/** provider 失败时由注册表生成的终止事件形状。 */
type FailureEvent = Extract<StreamEvent, { readonly type: 'error' | 'aborted' }>

/**
 * 把 provider 抛出的错误翻译成终止事件。
 *
 * `LlmProviderError` 的码原样保留；其它错误归为 `PROVIDER_ERROR`，消息沿用
 * `provider "<id>" failed: <detail>` 的形状；取消优先判断，统一落成 `ABORTED`。
 * @param route - 本次调用的 route，用于消息里的 provider 名。
 * @param error - provider 抛出的错误。
 * @param signal - 调用方给的取消信号；已中止时按取消处理。
 * @returns 一条 `error` 或 `aborted` 终止事件。
 */
export function failureEvent(
  route: ModelRoute,
  error: unknown,
  signal: AbortSignal | undefined,
): FailureEvent {
  const detail = error instanceof Error ? error.message : String(error)
  if (isAbort(error, signal)) {
    return Object.freeze({
      type: 'aborted',
      code: 'ABORTED',
      message: `provider "${route.provider}" aborted: ${detail}`,
    })
  }
  if (error instanceof LlmProviderError) {
    return Object.freeze({ type: 'error', code: error.code, message: error.message })
  }
  return Object.freeze({
    type: 'error',
    code: 'PROVIDER_ERROR',
    message: `provider "${route.provider}" failed: ${detail}`,
  })
}

/** 没有终止事件时补上的合成错误。 */
export const MISSING_TERMINAL: FailureEvent = Object.freeze({
  type: 'error',
  code: 'PROVIDER_ERROR',
  message: 'provider stream ended without a terminal event',
})

/**
 * 构造一条取消终止事件。
 * @param route - 当前链位的 route，用于消息里的 provider 名。
 * @param detail - 取消的具体说明。
 * @returns 冻结的 `aborted` 终止事件。
 */
export function abortedEvent(route: ModelRoute, detail: string): StreamEvent {
  return Object.freeze({
    type: 'aborted',
    code: 'ABORTED',
    message: `provider "${route.provider}" aborted: ${detail}`,
  })
}
