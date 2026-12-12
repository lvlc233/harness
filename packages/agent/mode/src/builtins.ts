/**
 * 内置模式：chat / plan / react。
 *
 * 内置模式只声明能力类型与组织方式；不出现任何 provider、模型名或工具名。
 * `<home>/modes/<id>.md` 与内置模式同名时覆盖内置版本。
 *
 * 计划是一种模式，不是会话开关：它和 chat / react 一样从模式列表里选，
 * 「先给计划、人看过再动手」由人选模式表达，没有第二个入口。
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

/**
 * 计划模式：能翻工作区，但只产出计划。
 *
 * 组织方式是工具循环而不是单次推理，因为计划要落到真实文件上：读不到代码的
 * 计划只能凭一句话编。打了工具就不能只靠组织方式禁止改动，所以「不修改」写在
 * 提示词里——和 react 的区别是它交出的是一份计划，不是做完的活。
 */
export const PLAN_MODE: AgentMode = Object.freeze({
  id: 'plan',
  description: 'Work out what would have to be done before anything is done: inspect the workspace, then write the plan down without changing it. Choose it when the job is large or risky enough that the plan itself should be seen and agreed on first.',
  prompt: 'Produce a plan, not the work. Read whatever you need to understand the workspace, then write the plan in markdown: what you found, the steps in order, the files each step touches, and the risks. Do not modify files, do not run commands that change state, and do not carry the plan out. End after the plan; the person decides when and how to execute it.',
  capabilities: Object.freeze({
    model: Object.freeze({ required: true }),
    tools: Object.freeze({ required: false }),
  }),
  organization: Object.freeze({ kind: 'tool-loop' }),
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
  [CHAT_MODE, PLAN_MODE, REACT_MODE].sort((left, right) => left.id.localeCompare(right.id)),
)

/**
 * 按 id 找一个内置模式。
 * @param id - 模式 id。
 * @returns 内置模式；不是内置模式时为 undefined。
 */
export function builtinMode(id: string): AgentMode | undefined {
  return builtinModes.find((mode) => mode.id === id)
}
