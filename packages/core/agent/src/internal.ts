/**
 * agent 运行时：投递队列、注入通道、状态机、driver host，以及由一个 Cordis
 * fiber 支撑的 handle。本模块拥有这些行为；它实现的公共契约在 `types.ts`
 * 与 `runtime-types.ts`。
 *
 * @module @new-harness/agent/internal
 */

import type { Context, Fiber } from 'cordis'
import { scopeTarget } from '@new-harness/scope'
import type { Scope } from '@new-harness/scope'
import { AgentError } from './types.ts'
import type {
  Agent,
  AgentHandle,
  AgentId,
  AgentInput,
  AgentPhase,
  CancelCause,
  InboxEntry,
  Injection,
  SendOptions,
} from './types.ts'
import type { AgentDriver, AgentDriverHost } from './runtime-types.ts'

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
  /** 该 agent 自己的域；它的 context 与随 agent 一起销毁的 fiber 都由它给出。 */
  readonly scope: Scope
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
  /** 该 agent 自己的域；销毁由这个域的 fiber 负责。 */
  readonly scope: Scope
  /** 该 agent 的 context，等于 `scope.ctx`。 */
  readonly ctx: Context
  /** 交还给创建方调用者的命令面。 */
  readonly handle: AgentHandle

  #fiber: Fiber
  #publisher: Context
  #onDispose: (agent: Agent) => void
  #driver: AgentDriver | undefined
  #host: AgentDriverHost
  #phase: AgentPhase = 'idle'
  #disposed = false
  #cause: CancelCause | undefined
  #pendingWake = false
  /** 是否有已交给 driver、但还没通过 idle()/fail() 结算的投递条目。 */
  #busy = false
  #queue: InboxEntry[] = []
  #injected: Injection[] = []
  #takers: Taker[] = []
  #idleWaiters: IdleWaiter[] = []
  #disposePromise: Promise<void> | undefined

  constructor(options: AgentRuntimeOptions) {
    this.id = options.id
    this.scope = options.scope
    this.ctx = options.scope.ctx
    this.#fiber = options.scope.ctx.fiber
    this.#publisher = options.publisher
    this.#onDispose = options.onDispose
    const self = this
    this.#host = {
      setPhase: (next) => this.#setPhase(next),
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
      send: (input, sendOptions) => this.#send(input, sendOptions),
      inject: (input) => this.#inject(input),
      cancel: (cause, cancelOptions) => this.#cancel(cause, cancelOptions),
      whenIdle: () => this.#whenIdle(),
      dispose: () => this.#dispose(),
    }
  }

  /** 当前生命周期阶段；与最近一次 `agent/phase` 迁移保持一致。 */
  get phase(): AgentPhase {
    return this.#phase
  }

  /**
   * 绑定 driver，发布 agent，然后启动 driver。
   * @param driver - 由已注册工厂创建的 driver。
   */
  start(driver: AgentDriver): void {
    this.#driver = driver
    this.#publisher.emit(scopeTarget(this.scope), 'agent/created', this)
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
   * 投递一条用户消息：进入单条 FIFO，默认唤醒 driver。
   * @param input - 待入队的内容、来源标签与不透明元数据。
   * @param options - `wake` 为 false 时只排队。
   */
  #send(input: AgentInput, options?: SendOptions): void {
    this.#assertLive()
    const entry: InboxEntry = {
      content: input.content,
      ...(input.blocks === undefined ? {} : { blocks: input.blocks }),
      source: input.source,
      metadata: input.metadata,
      at: Date.now(),
    }
    this.#queue.push(entry)
    this.#cause = undefined
    if (options?.wake !== false) {
      this.#pendingWake = true
      if (this.#phase === 'idle') this.#setPhase('running')
    }
    this.#publisher.emit(scopeTarget(this.scope), 'agent/inbox', this, entry)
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
    const next = this.#pendingWake ? this.#queue.shift() : undefined
    if (next) {
      this.#busy = true
      // 队列取空后唤醒标记复位，避免 stale wake 让后续 wake:false 的输入被提前交付。
      if (!this.#hasPending()) this.#pendingWake = false
      return Promise.resolve(next)
    }
    return new Promise<InboxEntry>((resolve, reject) => {
      this.#takers.push({ resolve, reject })
    })
  }

  #takeInjected(): Injection[] {
    return this.#injected.splice(0, this.#injected.length)
  }

  #hasPending(): boolean {
    return this.#queue.length > 0
  }

  #flushTakers(): void {
    while (this.#pendingWake && this.#takers.length > 0) {
      const next = this.#queue.shift()
      if (!next) {
        this.#pendingWake = false
        return
      }
      const taker = this.#takers.shift()!
      this.#busy = true
      taker.resolve(next)
      // 取空即复位，避免 stale wake 让后续 wake:false 的输入被提前交付。
      if (!this.#hasPending()) this.#pendingWake = false
    }
  }

  #setPhase(next: AgentPhase): void {
    if (this.#phase === next) return
    const previous = this.#phase
    this.#phase = next
    this.#publisher.emit(scopeTarget(this.scope), 'agent/phase', this, previous, next)
    // driver 可能通过 setPhase() 直接进入 idle；两条路径都要了结等待者。
    if (next === 'idle') this.#resolveIdleWaiters()
  }

  /** driver 报告本轮结束：投递队列为空时进入 idle，否则继续 running。 */
  #idle(): void {
    if (this.#disposed) return
    // idle()/fail() 是 driver 对已交出条目的结算，无论后面是否还有排队输入。
    this.#busy = false
    if (this.#hasPending()) {
      this.#setPhase('running')
      return
    }
    this.#setPhase('idle')
    this.#resolveIdleWaiters()
  }

  /**
   * 一次活动失败：发布 `agent/error`，reject 当前等待者，再回到 idle。
   * 失败不成为可观察阶段。
   * @param error - 原样转发给监听者与等待者的失败。
   */
  #fail(error: unknown): void {
    if (this.#disposed) return
    this.#busy = false
    this.#publisher.emit(scopeTarget(this.scope), 'agent/error', this, error)
    for (const waiter of this.#idleWaiters.splice(0)) waiter.reject(error)
    this.#setPhase('idle')
  }

  #whenIdle(): Promise<void> {
    if (this.#disposed) return Promise.resolve()
    // driver 已经结算且队列为空，才算真正空闲；只在 phase 上是 idle 不够。
    if (this.#phase === 'idle' && !this.#busy) return Promise.resolve()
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
    if (this.#disposed || this.#phase === 'stopping') return
    const resolvedCause = cause ?? { kind: 'user' }
    const keepInbox = options?.keepInbox === true
    const wasIdle = this.#phase === 'idle'
    this.#cause = resolvedCause
    if (!wasIdle) this.#setPhase('stopping')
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
      this.#queue.length = 0
      this.#pendingWake = false
    }
    if (this.#hasPending()) {
      // 保留的队列说明还有活要干：重新唤醒 driver，保持 running。
      this.#pendingWake = true
      this.#setPhase('running')
      this.#flushTakers()
      return
    }
    // 只有 driver 已经结算（没有在飞条目）才能立刻落 idle；否则停在
    // stopping，等 driver 通过 idle()/fail() 报告收尾。
    if (!this.#busy && !wasIdle) {
      this.#setPhase('idle')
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
    this.#queue.length = 0
    this.#injected.length = 0
    for (const taker of this.#takers.splice(0)) {
      taker.reject(new AgentError('AGENT_DISPOSED', `agent ${this.id} has been disposed`))
    }
    this.#resolveIdleWaiters()
    try {
      await this.#driver?.dispose?.()
    } finally {
      this.#publisher.emit(scopeTarget(this.scope), 'agent/disposed', this)
      await this.#fiber.dispose()
    }
  }
}
