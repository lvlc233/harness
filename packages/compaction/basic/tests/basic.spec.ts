/**
 * 压缩的契约测试：预算内不变、旧 tool 结果裁剪、正文截断、前缀丢弃与 tool 配对。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { LlmMessage } from '@new-harness/llm'
import { compactMessages } from '../src/index.ts'

/** 造一条普通消息。 */
function text(role: 'user' | 'assistant', content: string): LlmMessage {
  return { role, content }
}

/**
 * 把消息正文压成文本，供测试做字符串断言。
 * @param content - 消息正文；字符串或内容块数组。
 * @returns 字符串本身，或文本块拼起来的内容。
 */
function textOf(content: LlmMessage['content']): string {
  if (typeof content === 'string') return content
  return content.map((block) => (block.type === 'text' ? block.text : '')).join('')
}

/** 造一轮 tool 调用与结果。 */
function toolRound(id: string, result: string): LlmMessage[] {
  return [
    { role: 'assistant', content: 'calling', toolCalls: [{ callId: id, name: 'read_file', arguments: '{}' }] },
    { role: 'tool', toolCallId: id, content: result },
  ]
}

test('1) 预算内原样返回', () => {
  const messages: LlmMessage[] = [text('user', 'hi'), text('assistant', 'hello')]
  assert.equal(compactMessages(messages, { maxChars: 1000 }), messages)
})

test('2) 旧的 tool 结果被替换，最近消息保留', () => {
  const messages: LlmMessage[] = [
    ...toolRound('c1', 'x'.repeat(500)),
    text('user', 'latest'),
    text('assistant', 'answer'),
  ]
  const compacted = compactMessages(messages, { maxChars: 100, keepRecentMessages: 2 })
  assert.match(textOf(compacted[1]!.content), /^\[tool result pruned: 500 chars\]$/)
  assert.equal(compacted[1]!.role, 'tool')
  assert.equal(compacted[1]!.toolCallId, 'c1')
  assert.equal(compacted.at(-1)!.content, 'answer')
})

test('3) 仍超预算时截断旧正文并保留 toolCalls', () => {
  const messages: LlmMessage[] = [
    { role: 'assistant', content: 'y'.repeat(800), toolCalls: [{ callId: 'c1', name: 'read_file', arguments: '{"path":"a"}' }] },
    { role: 'tool', toolCallId: 'c1', content: 'ok' },
    text('user', 'latest'),
  ]
  const compacted = compactMessages(messages, { maxChars: 100, keepRecentMessages: 1, truncateTo: 40 })
  const first = compacted[0]!
  assert.equal(first.role, 'assistant')
  assert.match(textOf(first.content), /chars omitted/)
  assert.deepEqual(first.role === 'assistant' ? first.toolCalls : undefined, [{ callId: 'c1', name: 'read_file', arguments: '{"path":"a"}' }])
})

test('4) 极小预算下丢弃最旧前缀并插入省略标记，开头不是孤立 tool', () => {
  const messages: LlmMessage[] = [
    text('user', 'old one'),
    ...toolRound('c1', 'z'.repeat(200)),
    text('assistant', 'old two'),
    text('user', 'latest'),
  ]
  const compacted = compactMessages(messages, { maxChars: 50, keepRecentMessages: 1, truncateTo: 10 })
  assert.match(textOf(compacted[0]!.content), /^\[Earlier conversation omitted: \d+ messages\]$/)
  assert.notEqual(compacted[1]?.role, 'tool')
  assert.equal(compacted.at(-1)!.content, 'latest')
})

test('5) 前缀切点落在最近窗口内的 tool 时也丢掉孤立 tool，留下合法历史', () => {
  // keepRecent=3 → cutoff=2，切点正好落在 tool 消息上；旧实现只看
  // drop < cutoff，会把这条 tool 留在开头，provider 会拒绝“tool 没有前置
  // tool_calls”的请求。
  const messages: LlmMessage[] = [
    text('user', 'old'),
    { role: 'assistant', content: '', toolCalls: [{ callId: 'c1', name: 'read_file', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: 'a'.repeat(400) },
    text('user', 'latest'),
    text('assistant', 'answer'),
  ]
  const compacted = compactMessages(messages, { maxChars: 50, keepRecentMessages: 3, truncateTo: 10 })
  assert.match(textOf(compacted[0]!.content), /^\[Earlier conversation omitted: \d+ messages\]$/)
  assert.equal(compacted[1]!.role, 'user')
  assert.equal(compacted[1]!.content, 'latest')
  assert.equal(compacted.at(-1)!.content, 'answer')
  for (let index = 0; index < compacted.length; index += 1) {
    if (compacted[index]!.role !== 'tool') continue
    const previous = compacted[index - 1]
    assert.ok(previous?.role === 'assistant' && previous.toolCalls !== undefined)
  }
})
