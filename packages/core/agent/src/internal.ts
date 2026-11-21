/**
 * agent 运行时：队列、状态机、driver host，以及由一个 Cordis fiber 支撑的
 * handle。本模块拥有这些行为；它实现的公共契约在 `types.ts` 与
 * `runtime-types.ts`。
 *
 * @module harness/agent/internal
 */

import type { Context, Fiber } from 'cordis'
import { AgentError } from './types.ts'
import type {
  Agent,
  AgentHandle,
  AgentInput,
  AgentStatus,
  InboxEntry,
} from './types.ts'
import type { AgentDriver, AgentDriverHost } from './runtime-types.ts'

/** 一个队列条目及其全局入队序号。 */
interface QueuedEntry {
  /** 跨 nextTurn 与 nextStep 的全局入队顺序。 */
  readonly seq: number
  readonly entry: InboxEntry
}

/** 一个挂起的 `take()` 调用，等待下一个 followup/steer 条目。 */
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
  /** 注册表 id，在单个 service 实例内唯一。 */
  readonly id: string
  /** 创建时提供的会话标识。 */
  readonly sessionId: string
  /** 父 agent 的 id；根 agent 为 undefined。 */
  readonly parent: string | undefined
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
 * 单个 agent：它的队列、状态机、driver host 与公共 handle。
 * handle 对象只构建一次，因此 `handle.agent` 始终指向本实例。
 */
export class AgentRuntime implements Agent {
  /** 注册表 id，在单个 service 实例内唯一。 */
  readonly id: string
  /** 创建时提供的会话标识。 */
  readonly sessionId: string
  /** 父 agent 的 id；根 agent 为 undefined。 */
  readonly parent: string | undefined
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
  #cause: unknown
  #error: unknown
  #seq = 0
  #nextTurn: QueuedEntry[] = []
  #nextStep: QueuedEntry[] = []
  #injected: InboxEntry[] = []
  #takers: Taker[] = []
  #idleWaiters: IdleWaiter[] = []
  #disposePromise: Promise<void> | undefined

  constructor(options: AgentRuntimeOptions) {
    this.id = options.id
    this.sessionId = options.sessionId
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
      followup: (input) => this.#enqueue('followup', input, this.#nextTurn),
      steer: (input) => this.#enqueue('steer', input, this.#nextStep),
      inject: (input) => this.#inject(input),
      cancel: (cause, cancelOptions) => this.#cancel(cause, cancelOptions),
      whenIdle: () => this.#whenIdle(),
      dispose: () => this.#dispose(),
    }
  }

  /** 当前生命周期状态；与最近一次 `agent/status` 迁移保持一致。 */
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

  /** 收进一个会唤醒 driver 的条目，发布它，再交给等待中的 taker。 */
  #enqueue(kind: 'followup' | 'steer', input: AgentInput, queue: QueuedEntry[]): void {
    this.#assertLive()
    const entry: InboxEntry = {
      kind,
      content: input.content,
      source: input.source,
      at: Date.now(),
    }
    queue.push({ seq: ++this.#seq, entry })
    this.#cause = undefined
    if (this.#status === 'idle' || this.#status === 'failed') this.#setStatus('running')
    this.#publisher.emit('agent/inbox', this, entry)
    this.#flushTakers()
  }

  /** 收进一个注入条目，不唤醒 driver，也不改变状态。 */
  #inject(input: AgentInput): void {
    this.#assertLive()
    const entry: InboxEntry = {
      kind: 'inject',
      content: input.content,
      source: input.source,
      at: Date.now(),
    }
    this.#injected.push(entry)
    this.#publisher.emit('agent/inbox', this, entry)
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
    const next = this.#shift()
    if (next) return Promise.resolve(next.entry)
    return new Promise<InboxEntry>((resolve, reject) => {
      this.#takers.push({ resolve, reject })
    })
  }

  #takeInjected(): InboxEntry[] {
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
    while (this.#takers.length > 0) {
      const next = this.#shift()
      if (!next) return
      const taker = this.#takers.shift()!
      taker.resolve(next.entry)
    }
  }

  #setStatus(next: AgentStatus): void {
    if (this.#status === next) return
    const previous = this.#status
    this.#status = next
    if (next !== 'failed') this.#error = undefined
    this.#publisher.emit('agent/status', this, previous, next)
    // driver 可能通过 setStatus() 进入 idle；无论走哪条路径都要了结等待者。
    if (next === 'idle') this.#resolveIdleWaiters()
  }

  /** driver 报告本轮结束：只在队列为空时进入 idle。 */
  #idle(): void {
    if (this.#disposed) return
    // 仍有入队输入说明 driver 还有活：保持 running。
    if (this.#hasPending()) return
    this.#setStatus('idle')
    this.#resolveIdleWaiters()
  }

  #fail(error: unknown): void {
    if (this.#disposed) return
    this.#error = error
    this.#setStatus('failed')
    for (const waiter of this.#idleWaiters.splice(0)) waiter.reject(error)
  }

  #whenIdle(): Promise<void> {
    if (this.#disposed) return Promise.resolve()
    if (this.#status === 'failed') return Promise.reject(this.#error)
    if (this.#status === 'idle') return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      this.#idleWaiters.push({ resolve, reject })
    })
  }

  #resolveIdleWaiters(): void {
    for (const waiter of this.#idleWaiters.splice(0)) waiter.resolve()
  }

  #cancel(cause: unknown, options?: { keepInbox?: boolean }): void {
    if (this.#disposed || this.#status === 'cancelling') return
    const keepInbox = options?.keepInbox === true
    // 对 idle 的 agent 取消是合法的：不发状态 event，但仍会告知 driver，
    // 并且（按 keepInbox 处理后）队列仍会被清空。
    const wasIdle = this.#status === 'idle'
    this.#cause = cause
    if (!wasIdle) this.#setStatus('cancelling')
    if (this.#driver?.cancel) {
      try {
        const result = this.#driver.cancel(cause, keepInbox)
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
    }
    // 保留的输入说明确实还有活在排队：只要 driver 还有东西可取，就绝不报告
    // idle（契约 6）。队列为空 -> idle。
    if (this.#hasPending()) {
      this.#setStatus('running')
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
