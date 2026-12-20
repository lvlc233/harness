/**
 * context 层的公共词汇：一次组装的入参、section、工具 schema 来源、hook，
 * 以及组装产物。这里只声明形状；排序、插值、冻结与错误在 `index.ts`。
 *
 * 本模块不定义消息类型（归 record 的 projection），也不带请求语义（归 loop）。
 *
 * @module @new-harness/context/types
 */

import type { AgentId } from '@new-harness/agent'
import type { RecordId } from '@new-harness/record'
import type { LlmMessage, ToolSchema } from '@new-harness/llm'

/**
 * 一次 `assemble()` 调用的入参。
 *
 * `agentId` 与 `recordId` 只是透传给来源与 hook 的标识：本层不查找 agent、
 * 不读取 record，组装结果只依赖入参与注册表。
 */
export interface AssemblyInput {
  /** 正在为哪个 agent 组装材料。 */
  readonly agentId: AgentId
  /** 材料将写入哪条 record。 */
  readonly recordId: RecordId
  /** 已由 record 投影好的历史消息；context 只编排，不读 record。 */
  readonly messages?: readonly LlmMessage[]
  /** 调用方的注入文本，按给出顺序排在动态上下文之后。 */
  readonly injected?: readonly string[]
  /** 调用方直接给出的工具声明；与注册来源合并，重名报错。 */
  readonly tools?: readonly ToolSchema[]
  /** 本次专用的变量，优先于注册表里的同名变量。 */
  readonly variables?: Readonly<Record<string, string>>
}

/** 一段有序的 system 材料。 */
export interface Section {
  /** section 名；同一注册表内唯一，也是相同 order 下的排序键。 */
  readonly name: string
  /** 升序；相同 order 按 name 的 code-unit 顺序。缺省 0。 */
  readonly order?: number
  /** 支持 `{{name}}` 插值的文本。 */
  readonly text: string
}

/** 一批工具 schema 的来源；每次组装调用一次 `schemas()`。 */
export interface ToolSchemaSource {
  /** 来源名；同一注册表内唯一，只出现在错误消息里。 */
  readonly name: string
  /**
   * 计算本次组装贡献的 schema。
   * @param input - 本次组装的入参。
   * @returns 该来源贡献的 schema，按返回顺序拼接。
   */
  schemas(input: AssemblyInput): readonly ToolSchema[]
}

/** 在消息排好之前补充组装材料的钩子。 */
export interface AssembleHook {
  /** hook 名；同一注册表内唯一，也是相同 order 下的排序键。 */
  readonly name: string
  /** 升序；相同 order 按 name 的 code-unit 顺序。缺省 0。 */
  readonly order?: number
  /**
   * 提供固定的系统说明或本次请求的动态信息。
   * @param draft - 前一个 hook 交出的草稿，或初始组装得到的草稿。
   * @param input - 本次组装的入参，含投影过的历史消息。
   * @returns 下一个 hook 收到的草稿。
   */
  apply(draft: AssemblyDraft, input: AssemblyInput): AssemblyDraft
}

/** 已把缺省 order 解析成具体值的 section。 */
export interface ResolvedSection {
  /** section 名。 */
  readonly name: string
  /** 解析后的排序值；注册时缺省按 0 记。 */
  readonly order: number
  /** 插值后的文本。 */
  readonly text: string
}

/** 草稿与组装结果共有的材料。 */
interface AssemblyParts {
  /** 按 order/name 排好序、已插值的 section。 */
  readonly sections: readonly ResolvedSection[]
  /** section 文本按顺序用空行连接的渲染结果；system prompt 只是它的一种用法。 */
  readonly system: string
  /** 本次可用的工具声明，按来源注册顺序拼接。 */
  readonly tools: readonly ToolSchema[]
  /** 本次生效的变量：注册表与入参合并后的结果。 */
  readonly variables: Readonly<Record<string, string>>
}

/** hook 间传递的草稿。历史由 input.messages 提供，消息顺序统一由组装器决定。 */
export interface AssemblyDraft extends AssemblyParts {
  /** 当前请求的动态片段。各 hook 按执行顺序追加，组装器把它们合成一条消息。 */
  readonly dynamic: readonly string[]
}

/** 一次组装的冻结产物。loop 用它发送请求并写快照。 */
export interface Assembly extends AssemblyParts {
  /** 实际注入文本，含合并后的动态信息与调用方注入，供快照重建请求。 */
  readonly injected: readonly string[]
  /** 末条为用户消息时注入在它之前，其余情况追加到历史末尾。 */
  readonly messages: readonly LlmMessage[]
}
