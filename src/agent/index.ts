/**
 * Agent：一个活着的运行体。
 *
 * 这里只定义"是什么、怎么被操作、怎么被观察"，不定义怎么跑。
 * 跑起来靠注册进来的 factory（出厂的那个在 agent-loop/）；没有 factory 时
 * 注册表建不了 agent，直接报错。
 */
import type { Component, Context } from "cordis"
import type { AgentId, SessionId } from "../ids/index.ts"
import type { RecordPersistence } from "../record/index.ts"
import type { Scope } from "../scope/index.ts"
import type { ContentPart } from "../message/index.ts"
import type { Session } from "../record-session/index.ts"

export type AgentStatus = "idle" | "running" | "disposed"

export interface AgentInput {
  readonly parts: readonly ContentPart[]
  readonly source?: string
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

/** 出厂方式：给一套 options，建出可运行的 agent。 */
export interface AgentFactory {
  readonly name: string
  create(options: CreateAgentOptions): AgentHandle | Promise<AgentHandle>
}

export class AgentRegistry {
  private factory: AgentFactory | undefined
  private readonly handles = new Map<AgentId, AgentHandle>()

  /** 后设的替换先设的；撤销函数只在当前 factory 还是自己时才清空。 */
  setFactory(factory: AgentFactory): () => boolean {
    this.factory = factory
    return () => {
      if (this.factory !== factory) return false
      this.factory = undefined
      return true
    }
  }

  async create(options: CreateAgentOptions = {}): Promise<AgentHandle> {
    const factory = this.factory
    if (!factory) throw new Error("没有注册 agent 工厂")
    const handle = await factory.create(options)
    this.handles.set(handle.agent.id, handle)
    handle.agent.onStatus(status => {
      if (status === "disposed") this.handles.delete(handle.agent.id)
    })
    return handle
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
      ctx.reflect.provide("agents", new AgentRegistry())
    },
  }
}

export type { SessionId }
