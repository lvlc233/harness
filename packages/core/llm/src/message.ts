/**
 * 不可变消息构造器：插件与 SDK 组装 `ChatRequest` 时用它生成深拷贝并冻结的
 * `LlmMessage`，避免消息、内容块与工具调用和调用方共享可变数组。
 *
 * 只做最小形状校验：正文是字符串或非空内容块数组，tool 消息的调用 id 非空，
 * 工具调用只能挂在 assistant 消息上（由构造器签名保证）。请求级校验仍归注册表：
 * provider/model/messages 组合在 `stream()`/`call()` 时由 `assertValidRequest()`
 * 负责。形状词汇在 `types.ts`。
 *
 * @module @new-harness/llm/message
 */

import type { LlmContent, LlmMessage, ToolCall } from './types.ts'
import { assertValidContent } from './content.ts'
import { copyData, freezeData } from './request.ts'
import { invalid, isNonEmptyString } from './validate.ts'

/**
 * 构造一条 system 消息。
 *
 * 正文可以是纯文本字符串，也可以是内容块数组；两者都会先深拷贝再冻结，
 * 调用方之后修改传入的数组不会影响消息。
 * @param content - system 提示词正文。
 * @returns 冻结的 system 消息；只有 `role` 与 `content` 两个字段。
 */
export function systemMessage(content: LlmContent): LlmMessage {
  assertValidContent('system', content)
  return freezeData<LlmMessage>({ role: 'system', content: copyData(content) })
}

/**
 * 构造一条 user 消息。
 *
 * 正文可以是纯文本字符串，也可以是带图片/文件引用的内容块数组；数组必须非空。
 * @param content - user 消息正文。
 * @returns 冻结的 user 消息；只有 `role` 与 `content` 两个字段。
 */
export function userMessage(content: LlmContent): LlmMessage {
  assertValidContent('user', content)
  return freezeData<LlmMessage>({ role: 'user', content: copyData(content) })
}

/**
 * 构造一条 assistant 消息。
 *
 * 只有 assistant 消息允许携带工具调用，这是构造器签名本身给出的约束：
 * `toolCalls` 只出现在这个构造器的选项里。调用与正文都深拷贝并冻结。
 * @param content - assistant 回复正文。
 * @param options - 可选字段；`toolCalls` 省略时消息里不出现该键。
 * @returns 冻结的 assistant 消息。
 */
export function assistantMessage(
  content: LlmContent,
  options?: { readonly toolCalls?: readonly ToolCall[] },
): LlmMessage {
  assertValidContent('assistant', content)
  const toolCalls = options?.toolCalls
  return freezeData<LlmMessage>({
    role: 'assistant',
    content: copyData(content),
    ...(toolCalls === undefined ? {} : { toolCalls: copyData(toolCalls) }),
  })
}

/**
 * 构造一条 tool 结果消息。
 *
 * `callId` 用来把结果接回某次 assistant 工具调用，必须非空；`name` 是可选工具名，
 * 省略时消息里不出现该键。
 * @param callId - 这次结果应答的调用 id。
 * @param content - 工具结果正文。
 * @param options - 可选字段；`name` 省略时消息里不出现该键。
 * @returns 冻结的 tool 消息。
 */
export function toolResultMessage(
  callId: string,
  content: LlmContent,
  options?: { readonly name?: string },
): LlmMessage {
  assertValidContent('tool', content)
  if (!isNonEmptyString(callId)) invalid('role="tool" messages require a non-empty toolCallId')
  const name = options?.name
  return freezeData<LlmMessage>({
    role: 'tool',
    content: copyData(content),
    toolCallId: callId,
    ...(name === undefined ? {} : { name }),
  })
}
