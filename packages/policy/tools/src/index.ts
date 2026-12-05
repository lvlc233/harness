/**
 * 工具策略：按名字 allow/deny，并提供只读预设。
 *
 * 策略是 `ToolGuard`：放行返回 undefined，拦截返回一条错误结果。它不认识
 * 工具内容，也不改工具声明；是否放行完全由名字列表与 fallback 决定。
 *
 * @module @new-harness/tool-policy
 */

import type { ToolGuard } from '@new-harness/tools'

/** `createToolPolicy()` 的选项。 */
export interface ToolPolicyOptions {
  /** 始终允许的工具名。 */
  readonly allow?: readonly string[]
  /** 始终拒绝的工具名；优先于 allow。 */
  readonly deny?: readonly string[]
  /** 没有命中时的默认决定；默认 `deny`。 */
  readonly fallback?: 'allow' | 'deny'
}

/**
 * 创建按名字判定的工具策略。
 * @param options - allow/deny 与 fallback。
 * @returns 工具守卫。
 */
export function createToolPolicy(options: ToolPolicyOptions = {}): ToolGuard {
  const allow = new Set(options.allow ?? [])
  const deny = new Set(options.deny ?? [])
  const fallback = options.fallback ?? 'deny'
  return (call) => {
    if (deny.has(call.name)) {
      return { content: `tool "${call.name}" is blocked by policy`, isError: true }
    }
    if (allow.has(call.name)) return undefined
    if (fallback === 'allow') return undefined
    return { content: `tool "${call.name}" is blocked by policy`, isError: true }
  }
}

/** 只读工具下允许的工具；其余（包括未知工具）一律拒绝。 */
export const READ_ONLY_TOOLS: readonly string[] = Object.freeze([
  'read_file',
  'list_dir',
  'find_files',
  'search_text',
  'fetch_url',
  'skill_list',
  'skill_load',
  'ask_user',
  'todo_read',
  'todo_write',
])

/**
 * 只读工具策略：只允许读取类与无副作用工具。
 * @returns 工具守卫。
 */
export function readOnlyToolsPolicy(): ToolGuard {
  return createToolPolicy({ allow: READ_ONLY_TOOLS, fallback: 'deny' })
}
