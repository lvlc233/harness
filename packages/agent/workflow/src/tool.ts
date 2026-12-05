/**
 * `workflow` 模型工具：审阅脚本、启动 subagent、运行引擎并把结果包成 ToolResult。
 *
 * 安全顺序：先 `ctx.approval`（或挂载时注入的 approve）审阅**脚本原文**，拒绝或
 * 没有审批通道时直接返回 isError，零执行；通过后才创建 vm 并调用 subagents。
 * vm 只隔离 Node 全局，不是安全边界——审批才是。
 *
 * @module @new-harness/workflow/tool
 */

import type { Agent } from '@new-harness/agent'
import type { ApprovalRequest, ApprovalService } from '@new-harness/approval'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'
import type { Context } from 'cordis'
import { runWorkflowScript } from './engine.ts'
import type { WorkflowOutcome } from './types.ts'

/** 工具名。 */
export const WORKFLOW_TOOL_NAME = 'workflow'

/** 子 agent activation 的最小结构形状。 */
interface SubagentActivationLike {
  /** 最终结果；失败时 reject。 */
  readonly result: Promise<{ readonly content: string }>
  /** 中断当前工作。 */
  interrupt(): void
  /** 释放本次 activation。 */
  dispose(): Promise<void>
}

/** subagents 服务的最小结构形状。 */
interface SubagentsLike {
  startActivation(options: {
    readonly parent: Agent
    readonly prompt: string
    readonly label?: string
    readonly provider?: string
    readonly route?: { readonly provider?: string; readonly model?: string }
    readonly parentSessionId?: string
  }): Promise<SubagentActivationLike>
}

/** `mountWorkflowTool()` 的选项。 */
export interface WorkflowToolOptions {
  /** 工具工作目录；审批请求会带上。 */
  readonly cwd: string
  /** 整体超时毫秒；默认 120000。超时会 kill 子进程并中断已启动的 subagent。 */
  readonly timeoutMs?: number
  /** 脚本长度上限；默认 20000。 */
  readonly maxScriptLength?: number
  /** 同时运行的 subagent 数上限；默认 8。 */
  readonly maxConcurrentAgents?: number
  /** 单次运行的 subagent 总数上限；默认 32。 */
  readonly maxTotalAgents?: number
  /** 单次 `parallel()` / `pipeline()` 的 item 数上限；默认 64。 */
  readonly maxParallelItems?: number
  /** 同步初始片超时毫秒；默认 5000。 */
  readonly syncSliceTimeoutMs?: number
  /** 显式审批函数；优先于 `ctx.approval`。 */
  readonly approve?: (request: { readonly command: string; readonly cwd: string }) => boolean | Promise<boolean>
  /** 显式审批服务；缺省用 `ctx.approval`。 */
  readonly approval?: ApprovalService
  /** 显式 subagents 服务；缺省用 `ctx.subagents`（测试注入）。 */
  readonly subagents?: SubagentsLike
}

/**
 * 把运行结果包成模型可读的 JSON 文本。
 * @param outcome - 引擎结果。
 * @returns 工具结果。
 */
function toolResultOf(outcome: WorkflowOutcome): ToolResult {
  const payload = outcome.ok
    ? {
      ok: true,
      result: outcome.result,
      agentsStarted: outcome.agents.length,
      agents: outcome.agents,
      phases: outcome.phases,
      logs: outcome.logs,
      durationMs: outcome.durationMs,
    }
    : {
      ok: false,
      error: outcome.error,
      errorKind: outcome.errorKind,
      agentsStarted: outcome.agents.length,
      agents: outcome.agents,
      phases: outcome.phases,
      logs: outcome.logs,
      durationMs: outcome.durationMs,
    }
  return {
    content: JSON.stringify(payload, null, 2),
    ...(outcome.ok ? {} : { isError: true }),
  }
}

/**
 * 挂载 `workflow` 工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - cwd、审批与 subagents。
 * @returns 移除工具的 disposer。
 */
export function mountWorkflowTool(ctx: Context, options: WorkflowToolOptions): () => void {

  const tool: ToolDefinition = {
    name: WORKFLOW_TOOL_NAME,
    description:
      'Run a JavaScript workflow that fans work out to subagents. The script may call agent(prompt, {label?, provider?}), parallel(thunks), pipeline(items, ...stages), phase(name) and log(message), and must end with return <JSON value>. Requires approval before execution.',
    parameters: {
      type: 'object',
      properties: {
        script: {
          type: 'string',
          description: 'Plain JavaScript body with top-level await and a final return of a JSON-serializable value.',
        },
      },
      required: ['script'],
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return { content: 'workflow input must be an object with a script string', isError: true }
      }
      const script = (input as { script?: unknown }).script
      if (typeof script !== 'string' || script.trim() === '') {
        return { content: 'workflow script must be a non-empty string', isError: true }
      }

      // 审批先于一切：脚本原文就是被审阅的 command；拒绝/无通道时不创建 vm、不启动 subagent。
      // 服务在 execute 时再取：默认组合里 workflow 行比 host 包的 subagents 行先挂载。
      const approval = options.approval ?? (ctx.get('approval') as ApprovalService | undefined)
      const subagents = options.subagents
        ?? (ctx as unknown as { get(key: string): unknown }).get('subagents') as SubagentsLike | undefined
      const request: ApprovalRequest = {
        kind: 'command',
        command: script,
        cwd: options.cwd,
        tool: WORKFLOW_TOOL_NAME,
      }
      let allowed: boolean
      try {
        allowed = options.approve !== undefined
          ? await options.approve({ command: script, cwd: options.cwd })
          : approval === undefined
            ? false
            : await approval.decide(request)
      } catch (error) {
        return {
          content: `workflow approval failed: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        }
      }
      if (!allowed) {
        return {
          content: approval === undefined && options.approve === undefined
            ? 'workflow rejected: no approval provider mounted; script not executed'
            : 'workflow rejected by policy; script not executed',
          isError: true,
        }
      }

      const parent = context.agent
      if (parent === undefined) {
        return { content: 'workflow must run from an agent context', isError: true }
      }
      if (subagents === undefined) {
        return { content: 'workflow requires the subagent service; script not executed', isError: true }
      }

      const outcome = await runWorkflowScript(script, {
        runAgent: async (prompt, agentOptions, signal): Promise<string> => {
          const activation = await subagents.startActivation({
            parent,
            prompt,
            ...(agentOptions.label === undefined ? {} : { label: agentOptions.label }),
            ...(agentOptions.provider === undefined ? {} : { route: { provider: agentOptions.provider } }),
            ...(parent.sessionId === undefined ? {} : { parentSessionId: parent.sessionId }),
          })
          let aborted = false
          const onAbort = (): void => {
            aborted = true
            activation.interrupt()
          }
          signal.addEventListener('abort', onAbort, { once: true })
          try {
            const result = await activation.result
            return result.content
          } finally {
            signal.removeEventListener('abort', onAbort)
            await activation.dispose()
            if (aborted) throw new Error('workflow run ended while the subagent was running')
          }
        },
      }, {
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.maxScriptLength === undefined ? {} : { maxScriptLength: options.maxScriptLength }),
        ...(options.maxConcurrentAgents === undefined ? {} : { maxConcurrentAgents: options.maxConcurrentAgents }),
        ...(options.maxTotalAgents === undefined ? {} : { maxTotalAgents: options.maxTotalAgents }),
        ...(options.maxParallelItems === undefined ? {} : { maxParallelItems: options.maxParallelItems }),
        ...(options.syncSliceTimeoutMs === undefined ? {} : { syncSliceTimeoutMs: options.syncSliceTimeoutMs }),
      })
      return toolResultOf(outcome)
    },
  }
  return ctx.tools.declare(tool)
}
