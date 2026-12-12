/**
 * 内置模式：chat / react。
 *
 * 内置模式只声明能力类型、组织方式与默认策略；不出现任何 provider、模型名或
 * 工具名。`<home>/modes/<id>.md` 与内置模式同名时覆盖内置版本。
 *
 * 计划不在这里：它是会话级策略（core 的 `planning` 行），开关在人手上，不由
 * 判定选，也不该有第二个内置模式表达同一件事。
 *
 * @module @new-harness/mode/builtins
 */

import type { AgentMode } from './types.ts'

/** 缺省模式：没有指定模式时装配层使用它。 */
export const DEFAULT_MODE_ID = 'react'

/** 单次推理、只有模型能力的对话模式。 */
export const CHAT_MODE: AgentMode = Object.freeze({
  id: 'chat',
  // description 是写给“该用哪种方式”的判定看的：只说什么时候该用我，不写我怎么跑。
  description: 'Answer from what the model already knows, without touching the workspace: no file is read or written and no command runs. Choose it when the message only wants an answer, an explanation or a conversation.',
  prompt: 'You are a chat assistant. Answer directly from the conversation and your own knowledge. No tools are available in this mode.',
  capabilities: Object.freeze({
    model: Object.freeze({ required: true }),
  }),
  organization: Object.freeze({ kind: 'single' }),
})

/** 工具循环模式：模型能力必需，工具能力可选（槽位必须声明）。 */
export const REACT_MODE: AgentMode = Object.freeze({
  id: 'react',
  description: 'Work on the workspace itself: read files, change code, run commands, call tools, and keep going until the job is done. Choose it when the message asks for something to be found, changed, checked or executed.',
  prompt: 'Work step by step. Call tools when you need to inspect or change the workspace, then continue until the task is done.',
  capabilities: Object.freeze({
    model: Object.freeze({ required: true }),
    tools: Object.freeze({ required: false }),
  }),
  organization: Object.freeze({ kind: 'tool-loop' }),
})

/** 全部内置模式，按 id 排序。 */
export const builtinModes: readonly AgentMode[] = Object.freeze(
  [CHAT_MODE, REACT_MODE].sort((left, right) => left.id.localeCompare(right.id)),
)

/**
 * 按 id 找一个内置模式。
 * @param id - 模式 id。
 * @returns 内置模式；不是内置模式时为 undefined。
 */
export function builtinMode(id: string): AgentMode | undefined {
  return builtinModes.find((mode) => mode.id === id)
}
