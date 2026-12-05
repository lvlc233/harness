/**
 * Workflow 宿主进程与脚本子进程之间的受限 RPC 协议。
 *
 * 子进程只认识 `agent` / `parallel` / `pipeline` 三种请求，以及 `phase` / `log` 两种
 * 单向事件；脚本拿到的能力全部经由这里转发，宿主才是唯一能碰真实 subagent 的进程。
 * 上限校验（并发、总量、item 数）也在宿主做：子进程即便被脚本操纵，也只能得到宿主
 * 明确答复的请求，超限请求会被拒绝而不是偷偷执行。
 *
 * @module @new-harness/workflow/protocol
 */

import type { WorkflowFailureKind } from './types.ts'

/** 一次运行的硬上限快照；宿主与子进程按同一份值执行。 */
export interface WorkflowRuntimeCaps {
  /** 整体超时毫秒（从 fork 起算，含子进程启动）。 */
  readonly timeoutMs: number
  /** 同步初始片超时毫秒；脚本在第一次 `await` 之前只能占用这么久。 */
  readonly syncSliceTimeoutMs: number
  /** 同时运行的 subagent 数上限。 */
  readonly maxConcurrentAgents: number
  /** 单次运行的 subagent 总数上限（含排队中的请求）。 */
  readonly maxTotalAgents: number
  /** 单次 `parallel()` / `pipeline()` 调用的 item 数上限。 */
  readonly maxParallelItems: number
}

/** 子进程向宿主发起的 `agent()` RPC。 */
export interface WorkflowAgentRpc {
  /** 消息类型。 */
  readonly t: 'request'
  /** 请求 id；宿主按同 id 回应。 */
  readonly id: number
  /** 方法名。 */
  readonly method: 'agent'
  /** 未经过校验的 prompt；宿主负责校验并记录。 */
  readonly prompt: unknown
  /** 未经过校验的选项；宿主负责校验并记录。 */
  readonly options?: unknown
}

/** 子进程向宿主发起的 `parallel()` / `pipeline()` item 数校验 RPC。 */
export interface WorkflowItemsRpc {
  /** 消息类型。 */
  readonly t: 'request'
  /** 请求 id；宿主按同 id 回应。 */
  readonly id: number
  /** 方法名。 */
  readonly method: 'parallel' | 'pipeline'
  /** 本次调用的 item 数；由宿主对照上限校验。 */
  readonly items: unknown
}

/** 子进程发往宿主的全部消息。 */
export type WorkflowChildMessage =
  | WorkflowAgentRpc
  | WorkflowItemsRpc
  | { readonly t: 'phase'; readonly name: unknown }
  | { readonly t: 'log'; readonly message: unknown }
  | { readonly t: 'done'; readonly valueJson: string }
  | { readonly t: 'failed'; readonly error: string; readonly errorKind: WorkflowFailureKind }

/** 宿主发往子进程的全部消息。 */
export type WorkflowHostMessage =
  | { readonly t: 'start'; readonly script: string; readonly caps: WorkflowRuntimeCaps }
  | { readonly t: 'response'; readonly id: number; readonly ok: true; readonly value: string | null }
  | { readonly t: 'response'; readonly id: number; readonly ok: false; readonly error: string }
