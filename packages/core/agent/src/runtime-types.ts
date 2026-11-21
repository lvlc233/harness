/**
 * The seam between the agent runtime and its driver, and the lifecycle events
 * published to listeners.
 *
 * The agent state machine itself lives in `internal.ts`; the service that
 * mounts this package lives in `index.ts`. This module declares the contract
 * both sides code against and owns no behavior.
 *
 * @module harness/agent/runtime-types
 */

import type { Agent, AgentStatus, InboxEntry } from './types.ts'

/**
 * The runtime face handed to a driver. It is the only place a driver can
 * observe and mutate agent state.
 */
export interface AgentDriverHost {
  /**
   * Publish a status transition.
   * @param next - the status to enter.
   */
  setStatus(next: AgentStatus): void
  /** The driver finished a round; go idle when no queued input remains. */
  idle(): void
  /**
   * Fail the current activity and reject every pending {@link AgentHandle.whenIdle}.
   * @param error - the failure surfaced to waiters and `agent/status`.
   */
  fail(error: unknown): void
  /**
   * Next followup/steer entry in global enqueue order; suspends when empty.
   * @returns the next entry, or a rejection after disposal.
   */
  take(): Promise<InboxEntry>
  /**
   * Drain the injection queue without touching followup/steer.
   * @returns every entry queued since the previous drain, oldest first.
   */
  takeInjected(): InboxEntry[]
  /** Cause of the most recent cancel, until the next enqueue clears it. */
  readonly cause: unknown | undefined
  /** Whether the agent has been disposed. */
  readonly disposed: boolean
}

/** A driver bound to one agent; the service creates one per `create()`. */
export interface AgentDriver {
  /**
   * Bind the driver to a freshly published agent and start driving it.
   * @param agent - the read-only agent view.
   * @param host - the only channel for observing and mutating agent state.
   */
  start(agent: Agent, host: AgentDriverHost): void | Promise<void>
  /**
   * Stop the current round and drop or keep queued input.
   * @param cause - caller-supplied cancellation cause, also exposed via
   *   {@link AgentDriverHost.cause}.
   * @param keepInbox - whether queued followup/steer input survives the cancel.
   */
  cancel?(cause: unknown, keepInbox: boolean): void | Promise<void>
  /** Release driver resources; called once when the agent is disposed. */
  dispose?(): void | Promise<void>
}

declare module 'cordis' {
  interface Events {
    /**
     * One agent was published and its driver is about to start.
     * @param agent - the newly published agent.
     * @mode emit
     */
    'agent/created'(agent: Agent): void
    /**
     * The agent's lifecycle status changed.
     * @param agent - the agent whose status changed.
     * @param previous - the status left behind.
     * @param next - the status just entered.
     * @mode emit
     */
    'agent/status'(agent: Agent, previous: AgentStatus, next: AgentStatus): void
    /**
     * One entry was admitted to an agent's inbox. Emitted for followup, steer,
     * and inject alike, before any driver can take the entry.
     * @param agent - the agent whose inbox grew.
     * @param entry - the entry that was enqueued.
     * @mode emit
     */
    'agent/inbox'(agent: Agent, entry: InboxEntry): void
    /**
     * One agent left the registry after its driver and fiber were torn down.
     * @param agent - the exact disposed agent.
     * @mode emit
     */
    'agent/disposed'(agent: Agent): void
  }
}
