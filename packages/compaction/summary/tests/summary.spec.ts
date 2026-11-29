/**
 * 摘要压缩的契约测试：预算内不调用、超预算摘要、失败回退与无 user 边界。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { LlmMessage } from '@new-harness/llm'
import { createSummarizingCompactor } from '../src/index.ts'

/**
 * 把消息正文压成文本，供测试做字符串断言。
 * @param content - 消息正文；字符串或内容块数组。
 * @returns 字符串本身，或文本块拼起来的内容。
 */
function textOf(content: LlmMessage['content'] | undefined): string {
  if (typeof content === 'string') return content
  return (content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('')
}

/** 测试路由。 */
const ROUTE = { provider: 'stub', model: 'stub' } as const

/**
 * 造一个可观察的 llm。
 * @param reply - 返回文本或抛错。
 * @returns llm 与请求记录。
 */
function llm(reply: string | Error) {
  const requests: Array<{ messages: readonly LlmMessage[] }> = []
  return {
    requests,
    llm: {
      async call(request: { messages: readonly LlmMessage[] }) {
        requests.push(request)
        if (reply instanceof Error) throw reply
        return { text: reply }
      },
    },
  }
}

test('1) 预算内不调用模型', async () => {
  const fake = llm('unused')
  const compact = createSummarizingCompactor({ llm: fake.llm, route: ROUTE, maxChars: 1000 })
  const messages: LlmMessage[] = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
  ]
  assert.equal(await compact(messages), messages)
  assert.equal(fake.requests.length, 0)
})

test('2) 超预算时摘要旧前缀，保留最近 user 之后的消息', async () => {
  const fake = llm('SUMMARY')
  const compact = createSummarizingCompactor({ llm: fake.llm, route: ROUTE, maxChars: 50, keepRecentMessages: 1 })
  const messages: LlmMessage[] = [
    { role: 'user', content: 'x'.repeat(200) },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'recent question' },
  ]
  const compacted = await compact(messages)
  assert.equal(fake.requests.length, 1)
  assert.equal(fake.requests[0]?.messages[0]?.role, 'system')
  assert.equal(compacted[0]?.role, 'user')
  assert.match(textOf(compacted[0]?.content), /^\[Summary of earlier conversation\]\nSUMMARY/)
  assert.equal(compacted.at(-1)?.content, 'recent question')
})

test('3) 模型失败时回退到确定性压缩', async () => {
  const fake = llm(new Error('boom'))
  const compact = createSummarizingCompactor({ llm: fake.llm, route: ROUTE, maxChars: 50 })
  const messages: LlmMessage[] = [
    { role: 'user', content: 'x'.repeat(200) },
    { role: 'assistant', content: 'answer' },
    { role: 'user', content: 'recent' },
  ]
  const compacted = await compact(messages)
  assert.ok(compacted.every((message) => !textOf(message.content).startsWith('[Summary of earlier conversation]')))
})

test('4) 没有 user 边界时不调用模型', async () => {
  const fake = llm('SUMMARY')
  const compact = createSummarizingCompactor({ llm: fake.llm, route: ROUTE, maxChars: 20, keepRecentMessages: 1 })
  const messages: LlmMessage[] = [
    { role: 'assistant', content: 'a'.repeat(100) },
    { role: 'tool', toolCallId: 'c1', content: 'b'.repeat(100) },
  ]
  await compact(messages)
  assert.equal(fake.requests.length, 0)
})
