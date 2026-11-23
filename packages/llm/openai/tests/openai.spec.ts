/**
 * 通用 OpenAI 兼容 provider 的契约测试：文本流、请求映射、自定义 base URL 与缺 key。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDeepSeekProvider } from '@new-harness/llm-deepseek'
import type { ChatRequest } from '@new-harness/llm'
import { createOpenAICompatibleProvider } from '../src/index.ts'

/**
 * 把 chunk 数组包成 SSE 响应。
 * @param chunks - 流式 chunk。
 * @returns 响应。
 */
function sse(chunks: readonly unknown[]): Response {
  const text = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** 基础请求。 */
function request(): ChatRequest {
  return { route: { provider: 'openai', model: 'gpt-test' }, messages: [{ role: 'user', content: 'hi' }] }
}

test('1) 文本增量与 usage', async () => {
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => sse([
      { choices: [{ delta: { content: 'he' } }] },
      { choices: [{ delta: { content: 'llo' }, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 2, completion_tokens: 3 } },
    ])) as typeof fetch,
  })
  const events = []
  for await (const event of provider.stream(request())) events.push(event)
  assert.deepEqual(events.filter((event) => event.type === 'text-delta').map((event) => event.text), ['he', 'llo'])
  assert.equal((events.at(-1) as { finishReason?: string }).finishReason, 'stop')
  assert.deepEqual((events.at(-1) as { usage?: unknown }).usage, { inputTokens: 2, outputTokens: 3 })
})

test('2) 自定义 base URL、请求头与 body', async () => {
  let captured: { url: string; headers: Headers; body: Record<string, unknown> } | undefined
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'http://localhost:11434/v1/',
    headers: { 'x-custom': 'yes' },
    fetch: (async (url: string, init?: RequestInit) => {
      captured = {
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      }
      return sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }])
    }) as typeof fetch,
  })
  for await (const _event of provider.stream(request())) { /* drain */ }
  assert.equal(captured?.url, 'http://localhost:11434/v1/chat/completions')
  assert.equal(captured?.headers.get('authorization'), 'Bearer k')
  assert.equal(captured?.headers.get('x-custom'), 'yes')
  assert.equal(captured?.body.model, 'gpt-test')
})

test('3) 缺 key 报错，DeepSeek 复用同一实现', async () => {
  const previous = process.env.OPENAI_API_KEY
  delete process.env.OPENAI_API_KEY
  try {
    const provider = createOpenAICompatibleProvider({ baseUrl: 'https://example.test/v1' })
    await assert.rejects(async () => {
      for await (const _event of provider.stream(request())) { /* drain */ }
    }, /api key is missing/)
  } finally {
    if (previous !== undefined) process.env.OPENAI_API_KEY = previous
  }
  assert.equal(createDeepSeekProvider({ apiKey: 'k' }).constructor.name, 'DeepSeekProvider')
})
