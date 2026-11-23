/**
 * provider 重试中间件：只在还没向调用方产出任何事件之前重试。
 *
 * 一旦流出 text-delta/tool-call，就认为该次尝试已经可见，后续失败不再重试，
 * 避免重复输出。退避是简单的指数延迟，不区分错误类型。
 *
 * @module @new-harness/llm-retry
 */

import type { ChatRequest, LlmProvider, ProviderFactory, StreamEvent } from '@new-harness/llm'

/** `createRetryingProvider()` 的选项。 */
export interface RetryOptions {
  /** 首次失败后最多再试几次；默认 2。 */
  readonly retries?: number
  /** 第一次退避毫秒；之后翻倍；默认 250。 */
  readonly baseDelayMs?: number
  /** 每次准备重试时调用。 */
  readonly onRetry?: (attempt: number, error: unknown) => void
}

/** 默认重试次数。 */
const DEFAULT_RETRIES = 2

/** 默认退避。 */
const DEFAULT_BASE_DELAY_MS = 250

/**
 * 等待若干毫秒，可被取消。
 * @param ms - 毫秒。
 * @param signal - 取消信号。
 */
function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 包装一个 provider。
 * @param inner - 被包装的 provider。
 * @param options - 重试次数与退避。
 * @returns 带重试的 provider。
 */
export function createRetryingProvider(inner: LlmProvider, options: RetryOptions = {}): LlmProvider {
  const retries = options.retries ?? DEFAULT_RETRIES
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS
  return {
    async *stream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
      let attempt = 0
      for (;;) {
        let yielded = false
        try {
          for await (const event of inner.stream(request, signal)) {
            yielded = true
            yield event
          }
          return
        } catch (error) {
          if (yielded || attempt >= retries || signal?.aborted === true) throw error
          attempt += 1
          options.onRetry?.(attempt, error)
          await delay(baseDelayMs * 2 ** (attempt - 1), signal)
        }
      }
    },
  }
}

/**
 * 包装一个 provider 工厂。
 * @param factory - 原工厂。
 * @param options - 重试次数与退避。
 * @returns 新工厂。
 */
export function retryFactory(factory: ProviderFactory, options: RetryOptions = {}): ProviderFactory {
  return (route) => createRetryingProvider(factory(route), options)
}
