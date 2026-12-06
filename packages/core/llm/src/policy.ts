/**
 * LLM 调用的 attempt 策略机制：链位展开、attempt 报告、限流配额、重试退避，
 * 以及取消错误的构造与前置检查。
 *
 * 这里只有纯结构运算与配额状态，不持有 provider、不发请求：编排在注册表里。
 * 形状词汇在 `types.ts`。
 *
 * @module @new-harness/llm/policy
 */

import type {
  LlmAttemptReport,
  LlmFailureCode,
  LlmLimitPolicy,
  LlmProviderFailureCode,
  LlmProviderPolicy,
  LlmRetryPolicy,
  ModelRoute,
  ProviderId,
  StreamEvent,
} from './types.ts'

/** 重试退避的默认基数（毫秒）。 */
const DEFAULT_RETRY_BASE_DELAY_MS = 250

/** `requestsPerMinute` 的滑动窗口长度（毫秒）。 */
const RATE_WINDOW_MS = 60_000

/** 会触发同一目标内重试的失败码；其它失败直接进入下一个 fallback 目标。 */
export const RETRYABLE_FAILURES: ReadonlySet<LlmFailureCode> = new Set(['RATE_LIMIT', 'PROVIDER_ERROR'])

/** 调用链上的一个链位：真正的 provider 与模型名。 */
interface ChainTarget {
  /** 目标 provider 身份。 */
  readonly provider: ProviderId
  /** 目标模型名。 */
  readonly model: string
}

/** 一次 attempt 的实测耗时（毫秒，整数）。 */
export interface AttemptTiming {
  /** 从 attempt 开始到终止事件的耗时。 */
  readonly durationMs: number
  /** 从 attempt 开始到第一个非终止事件的耗时；没有产出任何事件时省略。 */
  readonly firstTokenMs?: number
}

/** 一次真实 attempt 的结局；终止事件由调用方决定是否转发。 */
export type AttemptOutcome =
  | {
    /** 正常结束。 */
    readonly outcome: 'completed'
    /** provider 的 `done` 事件，原样转发。 */
    readonly terminal: StreamEvent
    /** 是否已经向调用方转发过非终止事件。 */
    readonly visible: boolean
    /** 实测耗时；构建 provider 就失败的结局没有它。 */
    readonly timing?: AttemptTiming
  }
  | {
    /** 被取消。 */
    readonly outcome: 'cancelled'
    /** 取消终止事件，原样转发。 */
    readonly terminal: StreamEvent
    /** 是否已经向调用方转发过非终止事件。 */
    readonly visible: boolean
    /** 实测耗时；构建 provider 就失败的结局没有它。 */
    readonly timing?: AttemptTiming
  }
  | {
    /** 失败。 */
    readonly outcome: 'failed'
    /** 稳定失败码与说明。 */
    readonly failure: { readonly code: LlmProviderFailureCode; readonly message: string }
    /** 已翻译好的 `error` 终止事件。 */
    readonly terminal: StreamEvent
    /** 是否已经向调用方转发过非终止事件。 */
    readonly visible: boolean
    /** 端点要求的等待毫秒；只有抛出的 `LlmProviderError` 会带。 */
    readonly retryAfterMs?: number
    /** 实测耗时；构建 provider 就失败的结局没有它。 */
    readonly timing?: AttemptTiming
  }

/**
 * 一次逻辑调用的链位摘要。
 *
 * `stream()` 不保存它；`call()` 用它把「尝试过哪些 route」写进失败消息。
 */
export interface CallTrace {
  /** 按顺序尝试过的 `provider/model` 标签。 */
  readonly tried: string[]
}

/**
 * 组装一次逻辑调用要走的链：先主 provider，再按主 provider 策略里声明的顺序。
 * @param route - 请求里的 route，作为主链位与 fallback 的默认模型。
 * @param policy - 主 provider 当前生效的策略；没有策略时为 undefined。
 * @returns 有序的链位列表。
 */
export function chainOf(route: ModelRoute, policy: LlmProviderPolicy | undefined): readonly ChainTarget[] {
  const primary: ChainTarget = { provider: route.provider, model: route.model }
  if (policy?.fallback === undefined) return Object.freeze([primary])
  return Object.freeze([
    primary,
    ...policy.fallback.map((target) => ({
      provider: target.provider,
      model: target.model ?? route.model,
    })),
  ])
}

/**
 * 一次 attempt 结束后交给 `onAttempt` 的报告；未知字段不出现。
 * @param attempt - 本次 attempt 的序号（从 1 开始）。
 * @param target - 本次 attempt 的链位。
 * @param outcome - attempt 的结局；带实测耗时时一并写进报告。
 * @returns 冻结的报告对象。
 */
export function attemptReport(
  attempt: number,
  target: ChainTarget,
  outcome: AttemptOutcome,
): LlmAttemptReport {
  const terminal = outcome.terminal
  const usage = 'usage' in terminal ? terminal.usage : undefined
  const timing = outcome.timing === undefined
    ? {}
    : {
      durationMs: outcome.timing.durationMs,
      ...(outcome.timing.firstTokenMs === undefined
        ? {}
        : { firstTokenMs: outcome.timing.firstTokenMs }),
    }
  const base = {
    attempt,
    provider: target.provider,
    model: target.model,
    ...(usage === undefined ? {} : { usage }),
    ...timing,
  }
  if (outcome.outcome === 'completed') {
    return Object.freeze({ ...base, outcome: 'completed' as const })
  }
  if (outcome.outcome === 'cancelled') {
    return Object.freeze({
      ...base,
      outcome: 'cancelled' as const,
      error: Object.freeze({
        code: 'ABORTED' as const,
        message: (terminal as Extract<StreamEvent, { readonly type: 'aborted' }>).message,
      }),
    })
  }
  return Object.freeze({
    ...base,
    outcome: 'failed' as const,
    error: Object.freeze({ code: outcome.failure.code, message: outcome.failure.message }),
  })
}

/** 排队等配额的一次 attempt。 */
interface QuotaWaiter {
  /** 调用方的取消信号；排队期间被取消时立即出队。 */
  readonly signal?: AbortSignal
  /**
   * 拿到配额。
   * @param release - 归还配额的函数。
   */
  admit(release: () => void): void
  /**
   * 结算为失败。
   * @param error - 抛给 attempt 的错误。
   */
  reject(error: unknown): void
}

/**
 * 一个 provider 的限流配额：并发上限与每分钟 attempt 上限。
 *
 * 配额挂在注册记录上，跨调用共享；按 attempt 取用与归还，不按逻辑调用。
 * 窗口由可注入的时钟推进，等待由可注入的 `wait` 完成，两者都来自注册表，
 * 测试可以替换而不真的等 60 秒。
 */
export class AttemptGate {
  /** 当前生效的限流策略；`configure()` 成功时替换。 */
  private limits: LlmLimitPolicy | undefined
  /** 仍在排队等配额的 attempt，按到达顺序。 */
  private readonly waiters: QuotaWaiter[] = []
  /** 滑动窗口内已放行的开始时刻。 */
  private readonly starts: number[] = []
  /** 当前进行中的 attempt 数。 */
  private active = 0
  /** 是否已有一个 `pump()` 在推进队列。 */
  private pumping = false

  /**
   * @param clock - 读取当前时间的函数，驱动滑动窗口。
   * @param wait - 等待若干毫秒的函数；排队与窗口等待共用它。
   */
  constructor(
    private readonly clock: () => number,
    private readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>,
  ) {}

  /**
   * 替换限流策略并尝试放行排队中的 attempt。
   * @param limits - 新的限流策略；undefined 表示不限流。
   */
  setLimits(limits: LlmLimitPolicy | undefined): void {
    this.limits = limits
    void this.pump()
  }

  /**
   * 为一个 attempt 取配额；超限时排队直到放行。
   * @param signal - 调用方的取消信号；排队中被取消时以 AbortError 拒绝。
   * @returns 归还配额的函数；同一个 attempt 只能归还一次。
   */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted === true) throw abortError()
    return await new Promise<() => void>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }
      const waiter: QuotaWaiter = {
        signal,
        admit: (release) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(release)
        },
        reject: (error) => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        },
      }
      /** 排队期间被取消：出队并立即结算。 */
      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        waiter.reject(abortError())
        void this.pump()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
      void this.pump()
    })
  }

  /** 归还一个配额并放行队首。 */
  private release(): void {
    this.active -= 1
    void this.pump()
  }

  /**
   * 丢掉已经滑出窗口的开始时刻。
   * @param at - 当前时间。
   */
  private prune(at: number): void {
    while (this.starts.length > 0) {
      const oldest = this.starts[0]
      if (oldest === undefined || at - oldest < RATE_WINDOW_MS) return
      this.starts.shift()
    }
  }

  /**
   * 按 FIFO 放行能进的 attempt；队首等窗口时先等窗口，再继续。
   *
   * 同时只有一个 `pump()` 在推进，避免并发 `release()` 重复放行队首。
   */
  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.waiters.length > 0) {
        const limits = this.limits
        const concurrency = limits?.concurrency
        const perMinute = limits?.requestsPerMinute
        if (concurrency !== undefined && this.active >= concurrency) return
        if (perMinute !== undefined) {
          const at = this.clock()
          this.prune(at)
          if (this.starts.length >= perMinute) {
            const oldest = this.starts[0]
            const remaining = oldest === undefined ? 1 : Math.max(1, RATE_WINDOW_MS - (at - oldest))
            // 只等队首自己的信号：其它排队者还没到窗口判断，不需要各自的等待。
            try {
              await this.wait(remaining, this.waiters[0]?.signal)
            } catch {
              // 取消由该 waiter 的 abort 监听结算；这里继续推进队列。
            }
            continue
          }
        }
        const next = this.waiters.shift()
        if (next === undefined) return
        this.active += 1
        if (perMinute !== undefined) this.starts.push(this.clock())
        next.admit(() => this.release())
      }
    } finally {
      this.pumping = false
    }
  }
}

/**
 * 构造一个与 DOM/Node 无关的 AbortError。
 * @returns `name === 'AbortError'` 的错误。
 */
export function abortError(): Error {
  const error = new Error('call cancelled')
  error.name = 'AbortError'
  return error
}

/**
 * 调用前检查取消信号；已取消时抛 AbortError。
 * @param signal - 调用方传入的信号。
 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError()
}

/**
 * 计算一次重试退避的等待毫秒。
 *
 * 指数部分为 `baseDelayMs * 2^(index-1)`，受 `maxDelayMs` 上限约束；
 * `RATE_LIMIT` 且 provider 给出 `retryAfterMs` 时取两者较大值，退避上限不
 * 截断这段时限。
 * @param index - 已经失败的尝试序号（从 1 开始）。
 * @param retry - 该目标的重试策略；undefined 时用默认基数且不设上限。
 * @param code - 这次失败的失败码。
 * @param retryAfterMs - provider 要求的等待毫秒；没有时 undefined。
 * @returns 需要等待的毫秒数。
 */
export function backoffDelayMs(
  index: number,
  retry: LlmRetryPolicy | undefined,
  code: LlmProviderFailureCode,
  retryAfterMs: number | undefined,
): number {
  const base = retry?.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
  let delay = base * 2 ** (index - 1)
  const maxDelayMs = retry?.maxDelayMs
  if (maxDelayMs !== undefined) delay = Math.min(delay, maxDelayMs)
  if (code === 'RATE_LIMIT' && retryAfterMs !== undefined) {
    delay = Math.max(delay, retryAfterMs)
  }
  return delay
}
