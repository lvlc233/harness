import type { Context } from 'cordis'

/** Lifecycle status of one agent. */
export type AgentStatus = 'idle' | 'running' | 'cancelling' | 'failed'

/** Which queue an inbox entry belongs to. */
export type InboxKind = 'followup' | 'steer' | 'inject'

export interface InboxEntry {
  readonly kind: InboxKind
  readonly content: string
  readonly source?: string
  readonly at: number
}

export interface AgentInput {
  content: string
  source?: string
}

export interface AgentOptions {
  sessionId: string
  parent?: string
  setup?: (agentCtx: Context, agent: Agent) => void | Promise<void>
  /** Opaque payload forwarded to the registered driver factory. */
  driver?: unknown
}

/**
 * The read-only observation surface of one agent.
 * `status` only changes through the agent itself (driver host or handle).
 */
export interface Agent {
  readonly id: string
  readonly sessionId: string
  readonly parent: string | undefined
  /** Per-agent Cordis context: the `fiber.ctx` of this agent's own fiber. */
  readonly ctx: Context
  readonly status: AgentStatus
}

export interface AgentHandle {
  readonly agent: Agent
  /** Enqueue on nextTurn and wake the driver (idle -> running). */
  followup(input: AgentInput): void
  /** Enqueue on nextStep and wake the driver (idle -> running). */
  steer(input: AgentInput): void
  /** Enqueue on the injection queue only: no wake, no status change. */
  inject(input: AgentInput): void
  cancel(cause?: unknown, options?: { keepInbox?: boolean }): void
  whenIdle(): Promise<void>
  dispose(): Promise<void>
}

/**
 * The runtime seam handed to a driver. It is the only place a driver can
 * observe and mutate agent state.
 */
export interface AgentDriverHost {
  setStatus(next: AgentStatus): void
  /** The driver finished a round; go idle when no queued input remains. */
  idle(): void
  fail(error: unknown): void
  /** Next followup/steer entry in enqueue order; suspends when empty. */
  take(): Promise<InboxEntry>
  /** Drain the injection queue (does not touch followup/steer). */
  takeInjected(): InboxEntry[]
  readonly cause: unknown | undefined
  readonly disposed: boolean
}

export interface AgentDriver {
  start(agent: Agent, host: AgentDriverHost): void | Promise<void>
  cancel?(cause: unknown, keepInbox: boolean): void | Promise<void>
  dispose?(): void | Promise<void>
}

export interface AgentsService {
  create(options: AgentOptions): Promise<AgentHandle>
  get(id: string): Agent | undefined
  list(): readonly Agent[]
  /** Agents without a parent, in creation order. */
  roots(): readonly Agent[]
  /**
   * Register a driver factory; the most recently registered one is used.
   * Returns an unsubscribe function. Automatically removed with the plugin.
   */
  registerDriver(factory: (options: AgentOptions) => AgentDriver): () => void
}

export type AgentErrorCode = 'AGENT_NO_DRIVER' | 'AGENT_DISPOSED'

/** Errors thrown by the agent layer carry a stable `code` for callers. */
export class AgentError extends Error {
  readonly code: AgentErrorCode

  constructor(code: AgentErrorCode, message: string) {
    super(message)
    this.name = 'AgentError'
    this.code = code
  }
}

declare module 'cordis' {
  interface Context {
    agents: AgentsService
  }

  interface Events {
    'agent/created'(agent: Agent): void
    'agent/status'(agent: Agent, previous: AgentStatus, next: AgentStatus): void
    'agent/inbox'(agent: Agent, entry: InboxEntry): void
    'agent/disposed'(agent: Agent): void
  }
}
