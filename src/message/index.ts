/**
 * 模型看得见的一条消息。
 *
 * 角色和内容分种类，两类都用接口表扩张：加一种消息不用改这里，
 * 只要在 MessageRoleMap / ContentPartMap 里补一条。
 */
import type { MessageId } from "../ids/index.ts"
import type { ToolCall } from "../tools/contract.ts"

export interface TextPart {
  readonly type: "text"
  readonly text: string
}

export interface ToolCallPart {
  readonly type: "tool-call"
  readonly call: ToolCall
}

export interface ToolResultPart {
  readonly type: "tool-result"
  readonly call: ToolCall
  readonly value?: unknown
  readonly error?: string
}

/** 内容片段的注册表：扩展在这里加自己的片段类型。 */
export interface ContentPartMap {
  text: TextPart
  "tool-call": ToolCallPart
  "tool-result": ToolResultPart
}

/** 角色的注册表：扩展在这里加自己的角色。 */
export interface MessageRoleMap {
  system: "system"
  user: "user"
  assistant: "assistant"
  tool: "tool"
}

export type ContentPart = ContentPartMap[keyof ContentPartMap]
export type ContentPartType = keyof ContentPartMap
export type Role = MessageRoleMap[keyof MessageRoleMap]

export interface Message {
  readonly id: MessageId
  readonly role: Role
  readonly parts: readonly ContentPart[]
  /** 谁贡献的：用户、agent、插件名…… 默认取角色。 */
  readonly source?: string
}

export function message(
  id: MessageId,
  role: Role,
  parts: readonly ContentPart[],
  source?: string,
): Message {
  return { id, role, parts, ...(source === undefined ? {} : { source }) }
}

/** 只取文本片段；给只看文本的调用方用。 */
export function messageText(value: Message): string {
  return value.parts
    .filter((part): part is TextPart => part.type === "text")
    .map(part => part.text)
    .join("\n")
}
