/**
 * LLM 请求的校验与拷贝：把调用方给的 `ChatRequest` 拦成最小契约，再深拷贝并
 * 冻结成可安全转发给 provider 的副本；调用控制参数的校验也在这里。
 *
 * 只拦调用方笔误，不替 provider 判断模型语义。形状词汇在 `types.ts`，
 * 正文形状在 `content.ts`。
 *
 * @module @new-harness/llm/request
 */

import { LlmError } from './types.ts'
import type { ChatRequest, LlmCallControls } from './types.ts'
import { assertValidContent } from './content.ts'
import { invalid, isNonEmptyString, isStopList } from './validate.ts'

/**
 * 递归复制普通 JSON 数据（数组与普通对象逐层复制）；遇到 `Date`、`Map`、
 * `Set`、类实例等非普通对象时按路径抛错，而不是把它们复制成 `{}`。
 *
 * @param value - 待复制的值。
 * @param path - 该值在请求中的位置，从 `'request'` 起，用于错误消息。
 * @returns 与输入同形、与输入不共享引用的深拷贝。
 */
export function copyData<T>(value: T, path: string = 'request'): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item: unknown, index: number) => copyData(item, `${path}[${index}]`)) as T
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    const name: unknown = (prototype as { constructor?: { name?: unknown } }).constructor?.name
    const label = typeof name === 'string' && name !== '' ? name : 'object'
    throw new LlmError(
      'LLM_INVALID_REQUEST',
      `${path} is a ${label}; ChatRequest must be plain JSON data`,
    )
  }
  const copy: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) copy[key] = copyData(item, `${path}.${key}`)
  return copy as T
}

/**
 * 递归冻结普通数据，返回同一份引用。
 * @param value - 待冻结的值。
 * @returns 与输入同一引用、已被递归冻结的值。
 */
export function freezeData<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  for (const item of Object.values(value as Record<string, unknown>)) freezeData(item)
  return Object.freeze(value as object) as T
}

/**
 * 校验请求的最小契约；只拦调用方笔误，不替 provider 判断模型语义。
 * @param request - 待校验的请求。
 * @param resolved - 是否按「图片已解析」的边界校验正文。
 */
export function assertValidRequest(request: ChatRequest, resolved = false): void {
  if (!isNonEmptyString(request.route?.provider)) invalid('route.provider must be a non-empty string')
  if (!isNonEmptyString(request.route?.model)) invalid('route.model must be a non-empty string')
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    invalid('messages must contain at least one message')
  }
  for (const message of request.messages) {
    // 正文必填：字符串或非空内容块数组，形状不对时在到达 provider 前拦下。
    assertValidContent(message.role, message.content, resolved)
    // tool 结果必须能对回某次调用，否则 provider 无法把它接进对话。
    if (message.role === 'tool' && !isNonEmptyString(message.toolCallId)) {
      invalid('role="tool" messages require a non-empty toolCallId')
    }
    if (message.toolCalls !== undefined) {
      if (message.role !== 'assistant') {
        invalid('toolCalls are only valid on role="assistant" messages')
      }
      if (!Array.isArray(message.toolCalls)) invalid('toolCalls must be an array')
      for (const call of message.toolCalls) {
        if (!isNonEmptyString(call?.callId)) invalid('toolCalls[].callId must be a non-empty string')
        if (!isNonEmptyString(call?.name)) invalid('toolCalls[].name must be a non-empty string')
        if (typeof call?.arguments !== 'string') invalid('toolCalls[].arguments must be a string')
      }
    }
  }
  if (request.maxTokens !== undefined) {
    if (!Number.isInteger(request.maxTokens) || request.maxTokens <= 0) {
      invalid('maxTokens must be a positive integer')
    }
  }
  if (request.temperature !== undefined) {
    if (
      typeof request.temperature !== 'number'
      || !Number.isFinite(request.temperature)
      || request.temperature < 0
      || request.temperature > 2
    ) {
      invalid('temperature must be a number within [0,2]')
    }
  }
  if (request.reasoningEffort !== undefined && !isNonEmptyString(request.reasoningEffort)) {
    invalid('reasoningEffort must be a non-empty string')
  }
  if (request.toolChoice !== undefined) {
    if (typeof request.toolChoice !== 'object' || request.toolChoice === null ||
      !isNonEmptyString(request.toolChoice.name)) {
      invalid('toolChoice.name must be a non-empty string')
    }
    if (request.tools === undefined || !request.tools.some((tool) => tool.name === request.toolChoice?.name)) {
      invalid('toolChoice must name a tool listed in tools')
    }
  }
  if (request.stop !== undefined && !isStopList(request.stop)) {
    invalid('stop must be a non-empty array of non-empty strings')
  }
}

/**
 * 校验调用参数；失败抛 `LLM_INVALID_CALL_CONFIG`。
 * @param controls - 调用控制参数；undefined 表示没有显式参数。
 */
export function assertValidControls(controls: LlmCallControls | undefined): void {
  if (controls === undefined) return
  if (controls.reasoningEffort !== undefined && !isNonEmptyString(controls.reasoningEffort)) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: reasoningEffort must be a non-empty string',
    )
  }
  if (
    controls.maxTokens !== undefined
    && (!Number.isInteger(controls.maxTokens) || controls.maxTokens <= 0)
  ) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: maxTokens must be a positive integer',
    )
  }
  if (
    controls.temperature !== undefined
    && (typeof controls.temperature !== 'number'
      || !Number.isFinite(controls.temperature)
      || controls.temperature < 0
      || controls.temperature > 2)
  ) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: temperature must be a number within [0,2]',
    )
  }
  if (controls.stop !== undefined && !isStopList(controls.stop)) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: stop must be a non-empty array of non-empty strings',
    )
  }
}
