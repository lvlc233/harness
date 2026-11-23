/**
 * 待办工具：`todo_write` 整体替换清单，`todo_read` 读回。
 *
 * 状态只在这次挂载的内存里；跨会话持久化不在本包。工具只负责清单的形状
 * 与格式化，不做调度、不执行条目。
 *
 * @module @new-harness/tool-todo
 */

import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 一条待办的状态。 */
export type TodoStatus = 'pending' | 'in_progress' | 'completed'

/** 一条待办。 */
export interface TodoItem {
  /** 任务描述。 */
  readonly content: string
  /** 当前状态。 */
  readonly status: TodoStatus
}

/** 一次性最多接受的条目数。 */
const MAX_ITEMS = 50

/** 状态显示用的标记。 */
const MARKERS: Record<TodoStatus, string> = {
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
}

/**
 * 解析并校验 todo_write 的输入。
 * @param input - 模型给的值。
 * @returns 规范化后的清单。
 */
function parseInput(input: unknown): TodoItem[] {
  if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
  const value = (input as Record<string, unknown>).todos
  if (!Array.isArray(value)) throw new Error('"todos" must be an array')
  if (value.length > MAX_ITEMS) throw new Error(`"todos" may contain at most ${MAX_ITEMS} items`)
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) throw new Error(`todo ${index} must be an object`)
    const item = entry as Record<string, unknown>
    if (typeof item.content !== 'string' || item.content.trim().length === 0) {
      throw new Error(`todo ${index} needs a non-empty "content"`)
    }
    if (item.status !== 'pending' && item.status !== 'in_progress' && item.status !== 'completed') {
      throw new Error(`todo ${index} has an invalid status`)
    }
    return { content: item.content.trim(), status: item.status }
  })
}

/**
 * 把清单格式化成模型可读的文本。
 * @param todos - 当前清单。
 * @returns 多行文本。
 */
function format(todos: readonly TodoItem[]): string {
  if (todos.length === 0) return '(empty todo list)'
  return todos.map((todo) => `${MARKERS[todo.status]} ${todo.content}`).join('\n')
}

/**
 * 挂载待办工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @returns 移除这些工具的 disposer。
 */
export function mountTodoTools(ctx: Context): () => void {
  let todos: TodoItem[] = []
  const disposers: Array<() => void> = []

  const writeTool: ToolDefinition = {
    name: 'todo_write',
    description: 'Replace the current todo list. Each item has content and status.',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            },
            required: ['content', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['todos'],
      additionalProperties: false,
    },
    execute: (input): ToolResult => {
      todos = parseInput(input)
      return { content: format(todos) }
    },
  }

  const readTool: ToolDefinition = {
    name: 'todo_read',
    description: 'Read the current todo list.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: (): ToolResult => ({ content: format(todos) }),
  }

  disposers.push(ctx.tools.declare(writeTool))
  disposers.push(ctx.tools.declare(readTool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
