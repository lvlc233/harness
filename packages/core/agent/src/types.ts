/**
 * Domain vocabulary of the agent layer: the read-only view consumers hold,
 * the commands they drive it with, and the error they can branch on.
 *
 * Runtime state, the driver seam, and lifecycle events belong to
 * `runtime-types.ts`; this module declares shapes only and owns no behavior.
 *
 * @module harness/agent/types
 */

import type { Context } from 'cordis'

/** Lifecycle status of one agent. */
export type AgentStatus = 'idle' | 'running' | 'cancelling' | 'failed'

/** Which pending queue an inbox entry belongs to. */
export type InboxKind = 'followup' | 'steer' | 'inject'

/** One unit of input admitted to an agent's inbox. */
export interface InboxEntry {
  /** The queue this entry occupies. */
  readonly kind: InboxKind
  /** Caller-supplied text; the agent layer never interprets it. */
  readonly content: string
  /** Optional origin label, forwarded verbatim to the driver. */
  readonly source?: string
  /** Epoch milliseconds recorded when the entry was enqueued. */
  readonly at: number
}

/** Caller input accepted by {@link AgentHandle.followup}, `steer`, and `inject`. */
export interface AgentInput {
  /** Text to enqueue unchanged. */
  content: string
  /** Optional origin label, forwarded verbatim to the driver. */
  source?: string
}

/** Options for {@link AgentRegistry.create}. */
export interface AgentOptions {
  /** Session identity shared by the agent and its caller. */
  sessionId: string
  /** Id of the parent agent, or undefined for a root agent. */
  parent?: string
  /**
   * Runs against the agent's own fiber context before the agent is published.
   * A throw or rejection rolls the creation back.
   */
  setup?: (agentCtx: Context, agent: Agent) => void | Promise<void>
  /** Opaque payload forwarded to the registered driver factory. */
  driver?: unknown
}

/**
 * The read-only observation surface of one agent.
 *
 * `status` changes only through the agent itself (driver host or handle);
 * consumers observe it and never mutate it.
 */
export interface Agent {
  /** Registry id, unique within one service instance. */
  readonly id: string
  /** Session identity supplied at creation. */
  readonly sessionId: string
  /** Id of the parent agent, or undefined for a root agent. */
  readonly parent: string | undefined
  /** Per-agent Cordis context: the `fiber.ctx` of this agent's own fiber. */
  readonly ctx: Context
  /** Current lifecycle status; mirrors the latest `agent/status` transition. */
  readonly status: AgentStatus
}

/**
 * The command surface handed to the caller that created an agent.
 *
 * Every method is fire-and-forget except {@link whenIdle} and {@link dispose};
 * queued input wakes the driver according to the method's contract.
 */
export interface AgentHandle {
  /** The agent this handle commands. */
  readonly agent: Agent
  /**
   * Enqueue on the next-turn queue and wake the driver (idle -> running).
   * @param input - content and optional source label to enqueue.
   */
  followup(input: AgentInput): void
  /**
   * Enqueue on the next-step queue and wake the driver (idle -> running).
   * @param input - content and optional source label to enqueue.
   */
  steer(input: AgentInput): void
  /**
   * Enqueue on the injection queue only: no wake and no status change.
   * @param input - content and optional source label to enqueue.
   */
  inject(input: AgentInput): void
  /**
   * Abort the current round and clear both pending queues unless `keepInbox`
   * preserves them.
   * @param cause - caller-supplied cause exposed to the driver via
   *   {@link AgentDriverHost.cause}.
   * @param options - cancellation options; `keepInbox` keeps queued input.
   */
  cancel(cause?: unknown, options?: { keepInbox?: boolean }): void
  /**
   * Resolve once the agent reaches idle with no queued input left.
   * @returns fulfillment on idle, rejection on failure, or immediate
   *   fulfillment after disposal.
   */
  whenIdle(): Promise<void>
  /**
   * Dispose the agent, its driver, and its fiber context. Idempotent.
   * @returns fulfillment after driver and fiber teardown complete.
   */
  dispose(): Promise<void>
}

/** Stable codes carried by {@link AgentError}. */
export type AgentErrorCode = 'AGENT_NO_DRIVER' | 'AGENT_DISPOSED'

/** Errors thrown by the agent layer carry a stable {@link AgentErrorCode}. */
export class AgentError extends Error {
  /** Machine-readable reason the error was raised. */
  readonly code: AgentErrorCode

  /**
   * @param code - machine-readable reason the error was raised.
   * @param message - human-readable explanation.
   */
  constructor(code: AgentErrorCode, message: string) {
    super(message)
    this.name = 'AgentError'
    this.code = code
  }
}
