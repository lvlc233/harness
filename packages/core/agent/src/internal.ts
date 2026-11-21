/**
 * agent 运行时：投递队列、注入通道、状态机、driver host，以及由一个 Cordis
 * fiber 支撑的 handle。本模块拥有这些行为；它实现的公共契约在 `types.ts`
 * 与 `runtime-types.ts`。
 *
 * @module @new-harness/agent/internal
 */

import type { Context, Fiber } from 'cordis'
import { AgentError } from './types.ts'
import type {
  Agent,
  AgentHandle,
  AgentId,
  AgentInput,
  AgentStatus,
  CancelCause,
  DeliveryTarget,
  InboxEntry,
  Injection,
  SendOptions,
} from './types.ts'
import type { AgentDriver, AgentDriverHost } from './runtime-types.ts'

/** 一个投递队列条目及其全局入队序号。 */
interface QueuedEntry {
  /** 跨 next-turn 与 next-step 的全局入队顺序。 */
  readonly seq: number
  readonly entry: InboxEntry
}

/** 一个挂起的 `take()` 调用，等待下一个投递条目。 */
interface Taker {
  resolve(entry: InboxEntry): void
  reject(error: unknown): void
}

/** 一个挂起的 `whenIdle()` 调用，等待 agent 排空。 */
interface IdleWaiter {
  resolve(): void
  reject(error: unknown): void
}

/** {@link AgentRuntime} 的构造选项；由 service 填充。 */
export interface AgentRuntimeOptions {
  /** agent 身份，在单个 service 实例内唯一。 */
  readonly id: AgentId
  /** 父 agent 的 id；根 agent 为 undefined。 */
  readonly parent: AgentId | undefined
  /** 该 agent 自己的 fiber context。 */
  readonly ctx: Context
  /** 该 agent 拥有的 fiber；随 agent 一起销毁。 */
  readonly fiber: Fiber
  /** 发布 event 所用的 context：agents service 的 context。 */
  readonly publisher: Context
  /** 销毁时把该 agent 从 service 注册表中移除。 */
  readonly onDispose: (agent: Agent) => void
}

/**
 * driver 回调的返回值是否为本模块需要 await 的 thenable。
 * @param value - 待判定的回调结果。
 * @returns 当值上有可调用的 `then` 时为 true。
 */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function'
}

/**
 * 单个 agent：它的队列、注入通道、状态机、driver host 与公共 handle。
 * handle 对象只构建一次，因此 `handle.agent` 始终指向本实例。
 */
export class AgentRuntime implements Agent {
  /** agent 身份，在单个 service 实例内唯一。 */
  readonly id: AgentId
  /** 父 agent 的 id；根 agent 为 undefined。 */
  readonly parent: AgentId | undefined
  /** 该 agent 自己的 fiber context。 */
  readonly ctx: Context
  /** 交还给创建方调用者的命令面。 */
  readonly handle: AgentHandle

  #fiber: Fiber
  #publisher: Context
  #onDispose: (agent: Agent) => void
  #driver: AgentDriver | undefined
  #host: AgentDriverHost
  #status: AgentStatus = 'idle'
  #disposed = false
  #cause: CancelCause | undefined
  #seq = 0
  #pendingWake = false
  #nextTurn: QueuedEntry[] = []
  #nextStep: QueuedEntry[] = []
  #injected: Injection[] = []
  #takers: Taker[] = []
  #idleWaiters: IdleWaiter[] = []
  #disposePromise: Promise<void> | undefined

  constructor(options: AgentRuntimeOptions) {
    this.id = options.id
    this.parent = options.parent
    this.ctx = options.ctx
    this.#fiber = options.fiber
    this.#publisher = options.publisher
    this.#onDispose = options.onDispose
    const self = this
    this.#host = {
      setStatus: (next) => this.#setStatus(next),
      idle: () => this.#idle(),
      fail: (error) => this.#fail(error),
      take: () => this.#take(),
      takeInjected: () => this.#takeInjected(),
      get cause() {
        return self.#cause
      },
      get disposed() {
        return self.#disposed
      },
    }
    this.handle = {
      agent: this,
      send: (input, target, sendOptions) => this.#send(input, target, sendOptions),
      inject: (input) => this.#inject(input),
      cancel: (cause, cancelOptions) => this.#cancel(cause, cancelOptions),
      whenIdle: () => this.#whenIdle(),
      dispose: () => this.#dispose(),
    }
  }

  /** 当前生命周期阶段；与最近一次 `agent/status` 迁移保持一致。 */
  get status(): AgentStatus {
    return this.#status
  }

  /**
   * 绑定 driver，发布 agent，然后启动 driver。
   * @param driver - 由已注册工厂创建的 driver。
   */
  start(driver: AgentDriver): void {
    this.#driver = driver
    this.#publisher.emit('agent/created', this)
    const started = driver.start(this, this.#host)
    if (isThenable(started)) {
      started.then(undefined, (error: unknown) => this.#fail(error))
    }
  }

  /**
   * 回滚一个在发布前或发布中失败的 create()。
   * @param published - 失败之前 agent 是否已进入注册表。
   * @returns 在 fiber（以及发布过时的 agent）拆除完成后 fulfilled。
   */
  async abortCreate(published: boolean): Promise<void> {
    if (!published) {
      this.#disposed = true
      await this.#fiber.dispose()
      return
    }
    await this.#dispose()
  }

  /**
   * 投递一条用户消息：按目标排队，默认唤醒 driver。
   * @param input - 待入队的内容与可选来源标签。
   * @param target - 排到下一轮还是当前轮的下一个 step。
   * @param options - `wake` 为 false 时只排队。
   */
  #send(input: AgentInput, target: DeliveryTarget, options?: SendOptions): void {
    this.#assertLive()
    const entry: InboxEntry = {
      target,
      content: input.content,
      source: input.source,
      at: Date.now(),
    }
    const queue = target === 'next-turn' ? this.#nextTurn : this.#nextStep
    queue.push({ seq: ++this.#seq, entry })
    this.#cause = undefined
    if (options?.wake !== false) {
      this.#pendingWake = true
      if (this.#status === 'idle') this.#setStatus('running')
    }
    this.#publisher.emit('agent/inbox', this, entry)
    this.#flushTakers()
  }

  /** 收进一条注入上下文：不唤醒，也不改变状态。 */
  #inject(input: AgentInput): void {
    this.#assertLive()
    this.#injected.push({ content: input.content, source: input.source, at: Date.now() })
  }

  #assertLive(): void {
    if (this.#disposed) {
      throw new AgentError('AGENT_DISPOSED', `agent ${this.id} has been disposed`)
    }
  }

  #take(): Promise<InboxEntry> {
    if (this.#disposed) {
      return Promise.reject(new AgentError('AGENT_DISPOSED', `agent ${this.id} has been disposed`))
    }
    // 只有被唤醒过的队列才交给 driver；wake:false 的输入要等到下一次唤醒。
    const next = this.#pendingWake ? this.#shift() : undefined
    if (next) return Promise.resolve(next.entry)
    return new Promise<InboxEntry>((resolve, reject) => {
      this.#takers.push({ resolve, reject })
    })
  }

  #takeInjected(): Injection[] {
    return this.#injected.splice(0, this.#injected.length)
  }

  #shift(): QueuedEntry | undefined {
    const step = this.#nextStep[0]
    const turn = this.#nextTurn[0]
    if (!step) return this.#nextTurn.shift()
    if (!turn) return this.#nextStep.shift()
    return step.seq <= turn.seq ? this.#nextStep.shift() : this.#nextTurn.shift()
  }

  #hasPending(): boolean {
    return this.#nextTurn.length > 0 || this.#nextStep.length > 0
  }

  #flushTakers(): void {
    while (this.#pendingWake && this.#takers.length > 0) {
      const next = this.#shift()
      if (!next) {
        this.#pendingWake = false
        return
      }
      const taker = this.#takers.shift()!
      taker.resolve(next.entry)
    }
    if (!this.#hasPending()) this.#pendingWake = false
  }

  #setStatus(next: AgentStatus): void {
    if (this.#status === next) return
    const previous = this.#status
    this.#status = next
    this.#publisher.emit('agent/status', this, previous, next)
    // driver 可能通过 setStatus() 直接进入 idle；两条路径都要了结等待者。
    if (next === 'idle') this.#resolveIdleWaiters()
  }

  /** driver 报告本轮结束：只在投递队列为空时进入 idle。 */
  #idle(): void {
    if (this.#disposed) return
    if (this.#hasPending()) return
    this.#setStatus('idle')
    this.#resolveIdleWaiters()
  }

  /**
   * 一次活动失败：发布 `agent/error`，reject 当前等待者，再回到 idle。
   * 失败不成为可观察阶段。
   * @param error - 原样转发给监听者与等待者的失败。
   */
  #fail(error: unknown): void {
    if (this.#disposed) return
    this.#publisher.emit('agent/error', this, error)
    for (const waiter of this.#idleWaiters.splice(0)) waiter.reject(error)
    this.#setStatus('idle')
  }

  #whenIdle(): Promise<void> {
    if (this.#disposed) return Promise.resolve()
    if (this.#status === 'idle') return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      this.#idleWaiters.push({ resolve, reject })
    })
  }

  #resolveIdleWaiters(): void {
    for (const waiter of this.#idleWaiters.splice(0)) waiter.resolve()
  }

  /**
   * 请求停止：进入 stopping，交给 driver 收尾，再决定回到 idle 还是继续
   * running（保留队列时）。
   * @param cause - 停止原因；省略时记为 `{ kind: 'user' }`。
   * @param options - `keepInbox` 为真时保留已入队的投递条目。
   */
  #cancel(cause: CancelCause | undefined, options?: { keepInbox?: boolean }): void {
    if (this.#disposed || this.#status === 'stopping') return
    const resolvedCause = cause ?? { kind: 'user' }
    const keepInbox = options?.keepInbox === true
    const wasIdle = this.#status === 'idle'
    this.#cause = resolvedCause
    if (!wasIdle) this.#setStatus('stopping')
    if (this.#driver?.cancel) {
      try {
        const result = this.#driver.cancel(resolvedCause, keepInbox)
        if (isThenable(result)) {
          result.then(undefined, (error: unknown) => this.#fail(error))
        }
      } catch (error) {
        this.#fail(error)
        return
      }
    }
    if (!keepInbox) {
      this.#nextTurn.length = 0
      this.#nextStep.length = 0
      this.#pendingWake = false
    }
    if (this.#hasPending()) {
      // 保留的队列说明还有活要干：重新唤醒 driver，保持 running。
      this.#pendingWake = true
      this.#setStatus('running')
      this.#flushTakers()
      return
    }
    if (!wasIdle) {
      this.#setStatus('idle')
      this.#resolveIdleWaiters()
    }
  }

  #dispose(): Promise<void> {
    this.#disposePromise ??= this.#disposeInner()
    return this.#disposePromise
  }

  async #disposeInner(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#onDispose(this)
    this.#nextTurn.length = 0
    this.#nextStep.length = 0
    this.#injected.length = 0
    for (const taker of this.#takers.splice(0)) {
      taker.reject(new AgentError('AGENT_DISPOSED', `agent ${this.id} has been disposed`))
    }
    this.#resolveIdleWaiters()
    try {
      await this.#driver?.dispose?.()
    } finally {
      this.#publisher.emit('agent/disposed', this)
      await this.#fiber.dispose()
    }
  }
}
