/**
 * Workflow 脚本编排：进程级运行时 + `workflow` 工具入口。
 *
 * 脚本在独立子进程里跑，宿主只经受限 RPC 提供
 * `agent()/parallel()/pipeline()/phase()/log()`；超时/取消会 kill 子进程并中断
 * 已启动的 subagent。工具层负责审批、subagent 与结果包络；子进程里的 vm 隔离
 * 不是安全边界，审批才是。
 *
 * @module @new-harness/workflow
 */

export * from './types.ts'
export {
  DEFAULT_WORKFLOW_MAX_CONCURRENT_AGENTS,
  DEFAULT_WORKFLOW_MAX_PARALLEL_ITEMS,
  DEFAULT_WORKFLOW_MAX_SCRIPT_CHARS,
  DEFAULT_WORKFLOW_MAX_TOTAL_AGENTS,
  DEFAULT_WORKFLOW_SYNC_SLICE_TIMEOUT_MS,
  DEFAULT_WORKFLOW_TIMEOUT_MS,
  runWorkflowScript,
} from './engine.ts'
export { mountWorkflowTool, WORKFLOW_TOOL_NAME } from './tool.ts'
export type { WorkflowToolOptions } from './tool.ts'
export type { WorkflowRuntimeCaps } from './protocol.ts'
