/**
 * `ask_user` 工具：让 agent 通过宿主提供的提示向人提问。
 *
 * 工具本身不读终端、不等待输入；它只调用 `ask` 函数并返回答案。CLI、Web
 * 或测试各自实现 `ask`，因此工具不绑定交互方式。
 *
 * @module @new-harness/tool-ask-user
 */

import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 一次提问请求。 */
export interface AskUserRequest {
  /** 要问的问题。 */
  readonly question: string
  /** 可选的候选项；只是提示，回答仍是文本。 */
  readonly options?: readonly string[]
}

/** 提问函数；返回用户的回答。 */
export type AskUser = (request: AskUserRequest) => string | Promise<string>

/** `mountAskUserTool()` 的选项。 */
export interface AskUserToolOptions {
  /** 提问实现；由宿主提供。 */
  readonly ask: AskUser
}

/**
 * 挂载 `ask_user` 工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - 提问实现。
 * @returns 移除该工具的 disposer。
 */
export function mountAskUserTool(ctx: Context, options: AskUserToolOptions): () => void {
  const tool: ToolDefinition = {
    name: 'ask_user',
    description: 'Ask the human a question and wait for their answer.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question to ask.' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional choices to show; the answer is still free text.',
        },
      },
      required: ['question'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.question !== 'string' || value.question.trim().length === 0) {
        throw new Error('"question" must be a non-empty string')
      }
      let choices: string[] | undefined
      if (value.options !== undefined) {
        if (!Array.isArray(value.options) || value.options.some((item) => typeof item !== 'string')) {
          throw new Error('"options" must be an array of strings')
        }
        choices = value.options as string[]
      }
      const answer = await options.ask({
        question: value.question.trim(),
        ...(choices === undefined ? {} : { options: choices }),
      })
      return { content: answer.trim().length === 0 ? '(empty answer)' : answer }
    },
  }
  return ctx.tools.declare(tool)
}
