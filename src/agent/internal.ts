/**
 * The agent runtime: queues, status machine, driver host, and handle backed by
 * one Cordis fiber. This module owns the behavior; the public contract it
 * implements lives in `types.ts` and `runtime-types.ts`.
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

/** One queue entry plus its global enqueue sequence number. */
interface QueuedEntry {
  /** Global enqueue order across nextTurn and nextStep. */
  readonly seq: number
  readonly entry: InboxEntry
}

/** One suspended `take()` call waiting for the next followup/steer entry. */
interface Taker {
  resolve(entry: InboxEntry): void
  reject(error: unknown): void
}

/** One suspended `whenIdle()` call waiting for the agent to drain. */
interface IdleWaiter {
  resolve(): void
  reject(error: unknown): void
}

/** Construction options for {@link AgentRuntime}; filled by the service. */
export interface AgentRuntimeOptions {
  /** Registry id, unique within one service instance. */
  readonly id: string
  /** Session identity supplied at creation. */
  readonly sessionId: string
  /** Id of the parent agent, or undefined for a root agent. */
  readonly parent: string | undefined
  /** The agent's own fiber context. */
  readonly ctx: Context
  /** The fiber this agent owns; disposed with the agent. */
  readonly fiber: Fiber
  /** Context events are published on: the agents service context. */
  readonly publisher: Context
  /** Removes the agent from the service registry on disposal. */
  readonly onDispose: (agent: Agent) => void
}

/**
 * Whether a driver callback returned a thenable this module must await.
 * @param value - the callback result to classify.
 * @returns true when the value has a callable `then`.
 */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function'
}

/**
 * One agent: its queues, status machine, driver host and public handle.
 * The handle object is built once so `handle.agent` is always this instance.
 */
export class AgentRuntime implements Agent {
  /** Registry id, unique within one service instance. */
  readonly id: string
  /** Session identity supplied at creation. */
  readonly sessionId: string
  /** Id of the parent agent, or undefined for a root agent. */
  readonly parent: string | undefined
  /** The agent's own fiber context. */
  readonly ctx: Context
  /** The command surface handed back to the creating caller. */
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

  /** Current lifecycle status; mirrors the latest `agent/status` transition. */
  get status(): AgentStatus {
    return this.#status
  }

  /**
   * Bind the driver, publish the agent, then start the driver.
   * @param driver - the driver created by the registered factory.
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
   * Roll back a create() that failed before or during publication.
   * @param published - whether the agent reached the registry before failing.
   * @returns fulfillment after the fiber (and, when published, the agent) is torn down.
   */
  async abortCreate(published: boolean): Promise<void> {
    if (!published) {
      this.#disposed = true
      await this.#fiber.dispose()
      return
    }
    await this.#dispose()
  }

  /** Admit one waking entry, publish it, then hand it to a waiting taker. */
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

  /** Admit one injection entry without waking the driver or changing status. */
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
    // A driver may reach idle through setStatus(); settle waiters either way.
    if (next === 'idle') this.#resolveIdleWaiters()
  }

  /** Driver-reported end of round: go idle only when nothing is queued. */
  #idle(): void {
    if (this.#disposed) return
    // Queued input means the driver has more work: stay running.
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
    // Cancel on an idle agent is legal: no status events, but the driver is
    // still told and a (post keepInbox) queue is still cleared.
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
    // Kept input means real work is still queued: never report idle while the
    // driver has something left to take (contract 6). Empty queue -> idle.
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
