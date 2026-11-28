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
  /** 本次注入的模型可见内容，按给出顺序追加为用户角色消息。 */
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

/** 在组装结果上做替换的钩子。 */
export interface AssembleHook {
  /** hook 名；同一注册表内唯一，也是相同 order 下的排序键。 */
  readonly name: string
  /** 升序；相同 order 按 name 的 code-unit 顺序。缺省 0。 */
  readonly order?: number
  /**
   * 替换本次组装的结果。
   * @param assembly - 前一个 hook 或初始组装得到的产物。
   * @param input - 本次组装的入参。
   * @returns 替换后的 assembly；下一个 hook 收到它。
   */
  apply(assembly: Assembly, input: AssemblyInput): Assembly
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

/**
 * 一次组装的完整产物。
 *
 * 产物整体冻结：发送请求、拼接消息与快照由 loop 负责，本层只交出材料。
 */
export interface Assembly {
  /** 按 order/name 排好序、已插值的 section。 */
  readonly sections: readonly ResolvedSection[]
  /** section 文本按顺序用空行连接的渲染结果；system prompt 只是它的一种用法。 */
  readonly system: string
  /** 这一步模型看到的输入顺序：历史消息在前，注入内容插在最后一条用户消息之前。 */
  readonly messages: readonly LlmMessage[]
  /** 本次可用的工具声明，按来源注册顺序拼接。 */
  readonly tools: readonly ToolSchema[]
  /** 本次生效的变量：注册表与入参合并后的结果。 */
  readonly variables: Readonly<Record<string, string>>
}
