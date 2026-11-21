/**
 * 名义类型：字符串或数字加一个品牌，结构相同但品牌不同的值互不通用。
 *
 * 它只改静态类型，运行时还是普通值；所以落盘、过线、日志里都保持原样。
 */
declare const brand: unique symbol

export type Branded<T, K extends string> = T & { readonly [brand]: K }

export type AgentId = Branded<string, "AgentId">
export type SessionId = Branded<string, "SessionId">
export type RecordId = Branded<string, "RecordId">
export type MessageId = Branded<string, "MessageId">
export type ToolCallId = Branded<string, "ToolCallId">
export type StepNumber = Branded<number, "StepNumber">
export type Seq = Branded<number, "Seq">

export function agentId(value: string): AgentId {
  return value as AgentId
}

export function sessionId(value: string): SessionId {
  return value as SessionId
}

export function recordId(value: string): RecordId {
  return value as RecordId
}

export function messageId(value: string): MessageId {
  return value as MessageId
}

export function toolCallId(value: string): ToolCallId {
  return value as ToolCallId
}

export function step(value: number): StepNumber {
  return value as StepNumber
}

export function seq(value: number): Seq {
  return value as Seq
}
