/**
 * Agent：一个活着的运行体。
 *
 * 这里只定义"是什么、怎么被操作、怎么被观察"，不定义怎么跑。
 * 跑起来靠注册进来的 driver（出厂的那个在 agent-loop/）；没有 driver 时
 * 注册表仍然能建 agent，但它只收消息、不跑。
 */
import type { Component, Context } from "cordis"
import type { AgentId, SessionId } from "../ids/index.ts"
import { agentId, recordId } from "../ids/index.ts"
import type { RecordPersistence } from "../record/index.ts"
import { Record } from "../record/index.ts"
import type { Scope } from "../scope/index.ts"
import { createScope } from "../scope/index.ts"
import type { ContentPart } from "../message/index.ts"
import { Session } from "../record-session/index.ts"

export type AgentStatus = "idle" | "running" | "disposed"

export interface AgentInput {
  readonly parts: readonly ContentPart[]
  readonly source?: string
}

export interface InboxDrain {
  readonly followups: readonly AgentInput[]
  readonly steering: readonly AgentInput[]
  readonly injected: readonly AgentInput[]
}

export interface Agent {
  readonly id: AgentId
  readonly scope: Scope
  readonly session: Session
  readonly status: AgentStatus
  readonly signal: AbortSignal
  readonly parent: AgentId | undefined
  /** 下一轮：排队，跑完后处理。 */
  followup(input: AgentInput): void
  /** 下一步：正在跑时插进去。 */
  steer(input: AgentInput): void
  /** 只注入上下文，不唤醒。 */
  inject(input: AgentInput): void
  cancel(reason?: string): void
  whenIdle(): Promise<void>
  onStatus(listener: (status: AgentStatus) => void): () => boolean
  /** driver 用：取走队列，清空。 */
  drain(): InboxDrain
  /** driver 用：一步跑完后取走下一步插入的输入（steering/inject），followup 留在下一轮。 */
  drainMidStep(): InboxDrain
  hasPending(): boolean
  /** driver 用：改状态并通知。 */
  setStatus(status: AgentStatus): void
  /** driver 用：登记唤醒器。 */
  setWaker(waker: () => void): void
  dispose(): Promise<void>
}

export interface CreateAgentOptions {
  readonly id?: AgentId
  readonly session?: Session
  /** 落盘介质；给了就按 sessionId 开记录，进程重启后能读回。 */
  readonly sessionId?: SessionId
  readonly persistence?: RecordPersistence
  readonly parent?: AgentId
  readonly provider?: string
  readonly model?: string
}

export interface AgentHandle {
  readonly agent: Agent
  dispose(): Promise<void>
}

export interface AgentDriver {
  readonly name: string
  create(options: CreateAgentOptions): AgentHandle | Promise<AgentHandle>
}

class AgentImpl implements Agent {
  readonly id: AgentId
  readonly scope: Scope
  readonly session: Session
  readonly parent: AgentId | undefined
  private readonly controller = new AbortController()
  private readonly listeners = new Set<(status: AgentStatus) => void>()
  private readonly idleWaiters: (() => void)[] = []
  private readonly followups: AgentInput[] = []
  private readonly steering: AgentInput[] = []
  private readonly injected: AgentInput[] = []
  private current: AgentStatus = "idle"
  private waker: (() => void) | undefined
  private disposed = false

  constructor(ctx: Context, options: CreateAgentOptions) {
    this.id = options.id ?? agentId(crypto.randomUUID())
    this.parent = options.parent
    this.scope = createScope(ctx, this.id, `agent:${this.id}`)
    if (options.session) {
      this.session = options.session
    } else if (options.persistence) {
      const recordIdentifier = recordId(options.sessionId ?? crypto.randomUUID())
      this.session = new Session({ record: new Record(recordIdentifier, options.persistence) })
      // 从介质里读回来的记录可能停在工具调用中间：先补齐结果再交给人用。
      this.session.repairInterrupted()
    } else {
      this.session = new Session({ id: options.sessionId ? recordId(options.sessionId) : undefined })
    }
  }

  get status(): AgentStatus {
    return this.current
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  followup(input: AgentInput): void {
    this.assertAlive()
    this.followups.push(input)
    this.waker?.()
  }

  steer(input: AgentInput): void {
    this.assertAlive()
    this.steering.push(input)
    this.waker?.()
  }

  inject(input: AgentInput): void {
    this.assertAlive()
    this.injected.push(input)
  }

  cancel(reason = "cancelled"): void {
    this.session.append("interrupt", { reason })
    this.controller.abort(reason)
  }

  whenIdle(): Promise<void> {
    if (this.current === "idle") return Promise.resolve()
    return new Promise(resolve => this.idleWaiters.push(resolve))
  }

  onStatus(listener: (status: AgentStatus) => void): () => boolean {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  drain(): InboxDrain {
    const drain: InboxDrain = {
      followups: this.followups.splice(0),
      steering: this.steering.splice(0),
      injected: this.injected.splice(0),
    }
    return drain
  }

  /** driver 用：一步跑完后取走"下一步要插入"的输入；followup 留到下一轮。 */
  drainMidStep(): InboxDrain {
    return {
      followups: [],
      steering: this.steering.splice(0),
      injected: this.injected.splice(0),
    }
  }

  hasPending(): boolean {
    return this.followups.length > 0 || this.steering.length > 0
  }

  setStatus(status: AgentStatus): void {
    if (this.current === status) return
    this.current = status
    for (const listener of this.listeners) listener(status)
    if (status === "idle") {
      for (const resolve of this.idleWaiters.splice(0)) resolve()
    }
  }

  setWaker(waker: () => void): void {
    this.waker = waker
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.controller.abort("disposed")
    this.scope.dispose()
    this.setStatus("disposed")
    await this.session.flush()
  }

  private assertAlive(): void {
    if (this.disposed) throw new Error(`agent 已销毁：${this.id}`)
  }
}

/** 建一个 agent；driver 用它，外面的调用方用注册表。 */
export function createAgent(ctx: Context, options: CreateAgentOptions = {}): Agent {
  return new AgentImpl(ctx, options)
}

export class AgentRegistry {
  private readonly drivers: AgentDriver[] = []
  private readonly handles = new Map<AgentId, AgentHandle>()

  constructor(ctx: Context) {
    void ctx
  }

  register(driver: AgentDriver): () => boolean {
    this.drivers.push(driver)
    return () => {
      const index = this.drivers.indexOf(driver)
      if (index < 0) return false
      this.drivers.splice(index, 1)
      return true
    }
  }

  async create(options: CreateAgentOptions = {}): Promise<AgentHandle> {
    const driver = this.drivers.at(-1)
    if (!driver) throw new Error("没有注册 agent 驱动")
    const handle = await driver.create(options)
    this.handles.set(handle.agent.id, handle)
    const off = handle.agent.onStatus(status => {
      if (status === "disposed") this.handles.delete(handle.agent.id)
    })
    const dispose = handle.dispose.bind(handle)
    return {
      agent: handle.agent,
      dispose: async () => {
        off()
        await dispose()
      },
    }
  }

  get(id: AgentId): AgentHandle | undefined {
    return this.handles.get(id)
  }

  list(): readonly AgentHandle[] {
    return [...this.handles.values()]
  }

  roots(): readonly AgentHandle[] {
    return this.list().filter(handle => handle.agent.parent === undefined)
  }
}

declare module "cordis" {
  interface Context {
    agents?: AgentRegistry
  }
}

export function agentPlugin(): Component {
  return {
    name: "agents",
    apply(ctx: Context) {
      ctx.reflect.provide("agents", new AgentRegistry(ctx))
    },
  }
}

export type { SessionId }
