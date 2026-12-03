/**
 * provider 韧性中间件：全局并发/每分钟请求限流，以及只在首个事件产出前生效的
 * provider fallback。
 *
 * 两个包装都只改变「一次调用怎么开始、失败后怎么继续」，不改变事件形状：限流在
 * `stream()`/`call()` 开始时取配额，流结束、抛错或中止后归还；fallback 在主
 * provider 产出第一个事件之前失败时按声明顺序换下一个，已经产出事件之后的失败
 * 原样抛出——流内切换会让调用方看到两条流拼接的 token。
 *
 * 这里没有 HTTP、没有重试、没有具体供应商：重试由 `@new-harness/llm-retry`
 * 负责，本包只做「同时开几个」与「失败换谁」。
 *
 * @module @new-harness/llm-resilience
 */

import { LlmError, LlmProviderError } from '@new-harness/llm'
import type {
  ChatReply,
  ChatRequest,
  LlmFailureCode,
  LlmProvider,
  ModelRoute,
  ProviderFactory,
  StreamEvent,
} from '@new-harness/llm'

/** 每个限流窗口的长度；`requestsPerMinute` 用它做滑动窗口。 */
const WINDOW_MS = 60_000

/**
 * 窗口满时的重查间隔。
 *
 * 窗口由 `now()` 推进，因此注入时钟的调用方不需要真的等 60 秒；真实时钟下这
 * 25 毫秒的粒度可以忽略。轮询而不是一次 `setTimeout(剩余时间)` 是为了让可注入
 * 的时钟既能决定放行时刻，也能在测试里立刻推进。
 */
const RATE_RECHECK_MS = 25

/** 限流与 fallback 的选项。 */
export interface LimitOptions {
  /**
   * 同时进行中的调用上限。
   *
   * 正整数才生效；0、负数或非整数视为不限制。
   */
  readonly concurrency?: number
  /**
   * 每分钟允许开始的调用数上限，按 60 秒滑动窗口计。
   *
   * 正整数才生效；0、负数或非整数视为不限制。超限的调用排队等窗口释放，
   * 不直接拒绝。
   */
  readonly requestsPerMinute?: number
  /**
   * 读取当前时间的函数；默认 `Date.now`。
   *
   * 只影响 `requestsPerMinute` 的窗口判断，测试可注入假时钟。
   * @returns 当前时间戳，单位毫秒。
   */
  readonly now?: () => number
}

/** 跨调用共享的一份限流配额。 */
export interface ProviderLimiter {
  /**
   * 把一个 provider 套上这份配额。
   *
   * 返回的 provider 在每次 `stream()`/`call()` 开始前取配额，结束、抛错或中止
   * 后归还；provider 自身与事件形状都不变。
   * @param provider - 被包装的 provider。
   * @returns 套了同一份配额的 provider。
   */
  wrap(provider: LlmProvider): LlmProvider
}

/** 一次 fallback 目标：切到哪个 provider、用哪个模型、由谁构建。 */
export interface FallbackTarget {
  /** 目标 provider 身份；必须已挂载，否则调用会得到 provider 失败。 */
  readonly provider: string
  /** 目标模型；省略时沿用请求里的模型名。 */
  readonly model?: string
  /** 为本次调用构建目标 provider。 */
  readonly factory: ProviderFactory
}

/** fallback 的行为选项。 */
export interface FallbackOptions {
  /**
   * 哪些首事件前的终止算失败。
   *
   * `'error'`（默认）只在 `error` 终止事件或抛错时切换；`'error-and-abort'`
   * 还把 provider 自己结束的 `aborted` 终止事件算失败。调用方的 signal 已中止
   * 时永远不切换：取消是调用方意图，不是 provider 失败。
   */
  readonly on?: 'error' | 'error-and-abort'
}

/** `LlmProvider` 之外可选带非流式入口的 provider 形状；接口本身没有 `call()`。 */
interface CallCapableProvider extends LlmProvider {
  /** 可选的非流式入口。 */
  call?(request: ChatRequest, signal?: AbortSignal): Promise<ChatReply>
}

/** 会被 fallback 当作失败的终止事件。 */
type FailureEvent = Extract<StreamEvent, { readonly type: 'error' | 'aborted' }>

/** 一次尝试失败的具体形态：抛出的错误，或一条首事件即终止的事件。 */
type AttemptFailure =
  | { readonly kind: 'thrown'; readonly error: unknown }
  | { readonly kind: 'event'; readonly event: FailureEvent }

/** 一次 fallback 尝试的目标与工厂。 */
interface Attempt {
  /** 目标 provider 身份。 */
  readonly provider: string
  /** 目标模型名。 */
  readonly model: string
  /** 目标 provider 的工厂。 */
  readonly factory: ProviderFactory
}

/** 排队等待配额的一次调用。 */
interface PendingWaiter {
  /**
   * 拿到配额时结算。
   * @param release - 归还配额的函数。
   */
  admit(release: () => void): void
  /**
   * 被取消或无法放行时结算。
   * @param error - 抛给调用方的错误。
   */
  abort(error: unknown): void
}

/**
 * 把任意错误压成一行可读文本。
 * @param error - 捕获到的错误。
 * @returns 错误消息或字符串化结果。
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 构造一个与 DOM/Node 无关的 AbortError。
 * @param signal - 调用方的取消信号，其中可能带 `reason`。
 * @returns `name === 'AbortError'` 的错误；signal 的 reason 本身是 Error 时原样返回。
 */
function abortError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('call cancelled')
  error.name = 'AbortError'
  return error
}

/**
 * 判断调用方的取消信号是否已中止。
 *
 * 包一层函数是为了每次重新读 `aborted`：控制流分析会把同一个属性窄化成
 * `false`，而 await 之后它可能已经变了。
 * @param signal - 调用方的取消信号。
 * @returns 已中止时为 true。
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/**
 * 读取一个正整数配置。
 * @param value - 候选值。
 * @returns 正整数原值；其它情况为 undefined（视为不限制）。
 */
function positiveInteger(value: number | undefined): number | undefined {
  if (value === undefined) return undefined
  return Number.isInteger(value) && value > 0 ? value : undefined
}

/**
 * 创建一份可跨调用共享的限流配额。
 *
 * 两档限制同时生效时按 `concurrency` 排队、再按 `requestsPerMinute` 等窗口：
 * 队列严格 FIFO，队首等窗口时后面的调用不能插队。所有值缺省或非法时返回
 * undefined，调用方据此保持零行为变化。
 * @param options - 并发上限、每分钟上限与可注入的时钟。
 * @returns 共享限流器；没有任何生效限制时为 undefined。
 */
export function createLimiter(options: LimitOptions = {}): ProviderLimiter | undefined {
  const concurrency = positiveInteger(options.concurrency)
  const perMinute = positiveInteger(options.requestsPerMinute)
  if (concurrency === undefined && perMinute === undefined) return undefined
  const clock = options.now ?? Date.now
  /** 仍在队列里等配额的调用，按到达顺序。 */
  const waiters: PendingWaiter[] = []
  /** 已放行的调用开始时刻，只保留滑动窗口内的。 */
  const starts: number[] = []
  /** 等窗口释放的重查定时器；同一时刻最多一个。 */
  let timer: ReturnType<typeof setTimeout> | undefined
  /** 当前进行中的调用数。 */
  let active = 0

  /** 丢掉已经滑出窗口的开始时刻。 */
  function prune(at: number): void {
    while (starts.length > 0) {
      const oldest = starts[0]
      if (oldest === undefined || at - oldest < WINDOW_MS) return
      starts.shift()
    }
  }

  /**
   * 队首还要等多久窗口才让进。
   * @returns 0 表示现在可以放行；正数是需要等待的毫秒数。
   */
  function windowWait(): number {
    if (perMinute === undefined) return 0
    const at = clock()
    prune(at)
    if (starts.length < perMinute) return 0
    const oldest = starts[0]
    return oldest === undefined ? 0 : Math.max(1, WINDOW_MS - (at - oldest))
  }

  /**
   * 构造一次性的归还函数；重复调用无副作用。
   * @returns 归还配额的函数。
   */
  function releasePermit(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      active -= 1
      pump()
    }
  }

  /** 按 FIFO 把队首能进的调用放行；队首等窗口时挂一个重查定时器。 */
  function pump(): void {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    while (waiters.length > 0) {
      if (concurrency !== undefined && active >= concurrency) return
      const wait = windowWait()
      if (wait > 0) {
        timer = setTimeout(() => {
          timer = undefined
          pump()
        }, Math.min(wait, RATE_RECHECK_MS))
        return
      }
      const next = waiters.shift()
      if (next === undefined) return
      active += 1
      // 只有按分钟限流时才需要记开始时刻；否则这个数组会无限增长。
      if (perMinute !== undefined) starts.push(clock())
      next.admit(releasePermit())
    }
  }

  /**
   * 取一个配额；调用方用完必须归还。
   * @param signal - 可选的取消信号；排队中被取消时立即以 AbortError 退出队列。
   * @returns 归还配额的函数。
   */
  function acquire(signal: AbortSignal | undefined): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      if (isAborted(signal)) {
        reject(abortError(signal))
        return
      }
      const pending: PendingWaiter = {
        admit(release) {
          signal?.removeEventListener('abort', onAbort)
          resolve(release)
        },
        abort(error) {
          signal?.removeEventListener('abort', onAbort)
          reject(error)
        },
      }
      /**
       * 排队期间被取消：从队列里摘掉并立即结算。
       */
      function onAbort(): void {
        const index = waiters.indexOf(pending)
        if (index >= 0) waiters.splice(index, 1)
        pending.abort(abortError(signal))
        pump()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      waiters.push(pending)
      pump()
    })
  }

  /**
   * 包装一个 provider：每次开始调用前取配额，结束后归还。
   * @param provider - 被包装的 provider。
   * @returns 套了配额的 provider。
   */
  function wrap(provider: LlmProvider): LlmProvider {
    const inner: CallCapableProvider = provider
    const wrapped: CallCapableProvider = {
      async *stream(request, signal) {
        const release = await acquire(signal)
        try {
          for await (const event of inner.stream(request, signal)) yield event
        } finally {
          release()
        }
      },
    }
    // bind 住原来的 this：provider 的 call 可能是类方法，脱离实例会读不到状态。
    const call = inner.call?.bind(inner)
    if (call !== undefined) {
      wrapped.call = async (request, signal) => {
        const release = await acquire(signal)
        try {
          return await call(request, signal)
        } finally {
          release()
        }
      }
    }
    return wrapped
  }

  return { wrap }
}

/**
 * 给一个 provider 工厂套上限流。
 *
 * 配额在创建时建立一次、由该工厂产出的所有 provider 共享，因此 `concurrency`
 * 限制的是这个工厂下同时进行中的调用数。没有任何生效限制时原样返回 `factory`，
 * 不引入额外包装。
 * @param factory - 原 provider 工厂。
 * @param options - 并发上限、每分钟上限与可注入的时钟。
 * @returns 套了限流的工厂；没有生效限制时就是 `factory`。
 */
export function limitProvider(factory: ProviderFactory, options: LimitOptions = {}): ProviderFactory {
  const limiter = createLimiter(options)
  if (limiter === undefined) return factory
  return (route) => limiter.wrap(factory(route))
}

/**
 * 组装一次调用的尝试链：第一个是主 provider，其余按声明顺序。
 * @param route - 主 provider 的 route。
 * @param primary - 主 provider 工厂。
 * @param next - 依次尝试的备用目标。
 * @returns 有序的尝试列表。
 */
function buildAttempts(
  route: ModelRoute,
  primary: ProviderFactory,
  next: readonly FallbackTarget[],
): readonly Attempt[] {
  return [
    { provider: route.provider, model: route.model, factory: primary },
    ...next.map((target) => ({
      provider: target.provider,
      model: target.model ?? route.model,
      factory: target.factory,
    })),
  ]
}

/**
 * 把一次尝试的 route 冻结成对象。
 * @param attempt - 本次尝试。
 * @returns 冻结的 route。
 */
function routeOf(attempt: Attempt): ModelRoute {
  return Object.freeze({ provider: attempt.provider, model: attempt.model })
}

/**
 * 判断两个 route 是否指向同一个 provider 与模型。
 * @param left - 第一个 route。
 * @param right - 第二个 route。
 * @returns 两个字段都相同时为 true。
 */
function sameRoute(left: ModelRoute, right: ModelRoute): boolean {
  return left.provider === right.provider && left.model === right.model
}

/**
 * 把请求的 route 换成本次尝试的 route。
 * @param request - 原请求；可能已经冻结。
 * @param route - 本次尝试的 route。
 * @returns 原请求（route 相同时）或替换了 route 的冻结副本。
 */
function requestFor(request: ChatRequest, route: ModelRoute): ChatRequest {
  if (sameRoute(request.route, route)) return request
  return Object.freeze({ ...request, route })
}

/**
 * 判断一条终止事件是否属于 fallback 的失败。
 * @param event - provider 产出的事件。
 * @returns 是 `error` 或 `aborted` 终止事件时为 true。
 */
function isFailureEvent(event: StreamEvent): event is FailureEvent {
  return event.type === 'error' || event.type === 'aborted'
}

/**
 * 判断是否应该为这条首事件失败切换 provider。
 *
 * 调用方已经取消时不切换：取消不是 provider 失败，切换会让调用方拿到别的结果。
 * @param event - 首事件即终止的失败事件。
 * @param on - 本次 fallback 的失败口径。
 * @param signal - 调用方的取消信号。
 * @returns 应该切换时为 true。
 */
function shouldSwitch(
  event: FailureEvent,
  on: 'error' | 'error-and-abort',
  signal: AbortSignal | undefined,
): boolean {
  if (isAborted(signal)) return false
  if (event.type === 'error') return true
  return on === 'error-and-abort'
}

/**
 * 把一个抛出的错误整理成稳定的失败码与说明。
 * @param error - 抛出的错误。
 * @returns 失败码与说明；未知错误归为 `PROVIDER_ERROR`。
 */
function failureOf(error: unknown): { readonly code: LlmFailureCode; readonly message: string } {
  if (error instanceof LlmProviderError) return { code: error.code, message: error.message }
  if (error instanceof LlmError && error.failure !== undefined) {
    return { code: error.failure.code, message: error.failure.message }
  }
  return { code: 'PROVIDER_ERROR', message: describeError(error) }
}

/**
 * 组装「所有尝试都失败」的错误。
 *
 * 消息里带尝试过的 provider 链（`provider/model` 按顺序用 `→` 连接）；`failure`
 * 保留最后一次失败的码与说明，上层不必解析文本。
 * @param tried - 按顺序尝试过的 `provider/model` 标签。
 * @param failure - 最后一次失败的形态；一次都没产出事件时为 undefined。
 * @returns 带 `LLM_PROVIDER_FAILED` 稳定码的错误。
 */
function exhaustedError(tried: readonly string[], failure: AttemptFailure | undefined): LlmError {
  const chain = tried.join(' → ')
  if (failure === undefined) {
    return new LlmError(
      'LLM_PROVIDER_FAILED',
      `all llm providers failed (tried ${chain}): no attempt produced an event`,
      { code: 'PROVIDER_ERROR', message: 'no attempt produced an event' },
    )
  }
  if (failure.kind === 'event') {
    return new LlmError(
      'LLM_PROVIDER_FAILED',
      `all llm providers failed (tried ${chain}): ${failure.event.message}`,
      { code: failure.event.code, message: failure.event.message },
    )
  }
  const detail = failureOf(failure.error)
  return new LlmError(
    'LLM_PROVIDER_FAILED',
    `all llm providers failed (tried ${chain}): ${detail.message}`,
    detail,
  )
}

/**
 * 包装一个 provider 工厂：主 provider 在第一个事件产出前失败时依次切到备用目标。
 *
 * 首事件前失败包括：工厂抛错、流在首个 `next()` 前抛错、首事件就是 `error`
 * （`on: 'error-and-abort'` 时还包括首事件是 `aborted`）。切换时用目标 provider
 * 与目标模型重建 provider，并替换请求里的 route，因此 provider 看到的 route 与
 * 它自己的身份一致。已经产出事件后的失败不再切换：抛错原样抛，终止事件原样
 * 转发。全部失败时抛一个带尝试链的 `LLM_PROVIDER_FAILED`。
 *
 * provider 若带非流式 `call()`，同一套切换规则也套在它上面；没有 `call()` 的
 * 目标按一次失败处理并继续下一个。
 * @param primary - 主 provider 工厂。
 * @param next - 依次尝试的备用目标，按数组顺序。
 * @param options - 失败口径。
 * @returns 带 fallback 的工厂。
 */
export function fallbackProvider(
  primary: ProviderFactory,
  next: readonly FallbackTarget[],
  options: FallbackOptions = {},
): ProviderFactory {
  const on = options.on ?? 'error'
  return (route) => {
    const attempts = buildAttempts(route, primary, next)
    const provider: CallCapableProvider = {
      async *stream(request, signal) {
        const tried: string[] = []
        let last: AttemptFailure | undefined
        for (const attempt of attempts) {
          if (isAborted(signal)) throw abortError(signal)
          const attemptRoute = routeOf(attempt)
          tried.push(`${attempt.provider}/${attempt.model}`)
          let inner: LlmProvider
          try {
            inner = attempt.factory(attemptRoute)
          } catch (error) {
            last = { kind: 'thrown', error }
            continue
          }
          let yielded = false
          let failure: AttemptFailure | undefined
          try {
            for await (const event of inner.stream(requestFor(request, attemptRoute), signal)) {
              // 首个事件就是失败终止：不转发，换下一个 provider。
              if (!yielded && isFailureEvent(event) && shouldSwitch(event, on, signal)) {
                failure = { kind: 'event', event }
                break
              }
              yielded = true
              yield event
              if (event.type === 'done' || event.type === 'error' || event.type === 'aborted') return
            }
          } catch (error) {
            // 首事件后失败不切换：流内切换会让调用方看到两条流拼接的 token。
            if (yielded || isAborted(signal)) throw error
            failure = { kind: 'thrown', error }
          }
          if (!yielded) {
            last = failure ?? {
              kind: 'thrown',
              error: new Error('provider stream ended without any event'),
            }
            continue
          }
          // 已经产出事件但流没给终止事件：不再切换，缺的终止事件由注册表补。
          return
        }
        throw exhaustedError(tried, last)
      },
      async call(request, signal) {
        const tried: string[] = []
        let last: AttemptFailure | undefined
        for (const attempt of attempts) {
          if (isAborted(signal)) throw abortError(signal)
          const attemptRoute = routeOf(attempt)
          tried.push(`${attempt.provider}/${attempt.model}`)
          let inner: CallCapableProvider
          try {
            inner = attempt.factory(attemptRoute)
          } catch (error) {
            last = { kind: 'thrown', error }
            continue
          }
          // bind 住原来的 this：provider 的 call 可能是类方法，脱离实例会读不到状态。
          const call = inner.call?.bind(inner)
          if (call === undefined) {
            last = {
              kind: 'thrown',
              error: new Error(
                `provider "${attempt.provider}" does not support non-streaming call()`,
              ),
            }
            continue
          }
          try {
            return await call(requestFor(request, attemptRoute), signal)
          } catch (error) {
            if (isAborted(signal)) throw error
            last = { kind: 'thrown', error }
          }
        }
        throw exhaustedError(tried, last)
      },
    }
    return provider
  }
}
