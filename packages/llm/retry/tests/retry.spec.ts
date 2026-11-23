/**
 * 重试中间件的契约测试：首事件前重试、首事件后不重试、onRetry。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatRequest, LlmProvider } from '@new-harness/llm'
import { createRetryingProvider } from '../src/index.ts'

/** 基础请求。 */
const request: ChatRequest = {
  route: { provider: 'stub', model: 'stub' },
  messages: [{ role: 'user', content: 'hi' }],
}

test('1) 首个事件前失败会重试并成功', async () => {
  let calls = 0
  const retried: number[] = []
  const inner: LlmProvider = {
    async *stream() {
      calls += 1
      if (calls === 1) throw new Error('transient')
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  }
  const provider = createRetryingProvider(inner, {
    retries: 1,
    baseDelayMs: 1,
    onRetry: (attempt) => retried.push(attempt),
  })
  const events = []
  for await (const event of provider.stream(request)) events.push(event)
  assert.equal(calls, 2)
  assert.deepEqual(retried, [1])
  assert.deepEqual(events.map((event) => event.type), ['text-delta', 'done'])
})

test('2) 已经产出事件后失败不重试', async () => {
  let calls = 0
  const inner: LlmProvider = {
    async *stream() {
      calls += 1
      yield { type: 'text-delta', text: 'partial' }
      throw new Error('broken')
    },
  }
  const provider = createRetryingProvider(inner, { retries: 3, baseDelayMs: 1 })
  await assert.rejects(async () => {
    for await (const _event of provider.stream(request)) { /* drain */ }
  }, /broken/)
  assert.equal(calls, 1)
})
