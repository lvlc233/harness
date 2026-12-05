/**
 * Workflow 脚本编排：纯 vm 引擎 + `workflow` 工具入口。
 *
 * 引擎只提供 `agent()/parallel()/pipeline()/phase()/log()` 与最终返回值，不碰真实
 * subagent；工具层负责审批、subagent 与结果包络。vm 隔离不是安全边界，审批才是。
 *
 * @module @new-harness/workflow
 */

export * from './types.ts'
export {
  DEFAULT_WORKFLOW_MAX_SCRIPT_CHARS,
  DEFAULT_WORKFLOW_TIMEOUT_MS,
  runWorkflowScript,
} from './engine.ts'
export { mountWorkflowTool, WORKFLOW_TOOL_NAME } from './tool.ts'
export type { WorkflowToolOptions } from './tool.ts'
