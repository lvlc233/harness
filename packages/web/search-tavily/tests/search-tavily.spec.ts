/**
 * Tavily 后端的契约测试：请求形状、结果映射、缺 key 与 HTTP 错误。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTavilySearch } from '../src/index.ts'

test('1) 发送查询并映射结果', async () => {
  let captured: { url: string; init: RequestInit } | undefined
  const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
    captured = { url: String(url), init: init ?? {} }
    return new Response(JSON.stringify({
      results: [
        { title: 'One', url: 'https://example.com/1', content: 'first' },
        { title: 'Two', url: 'https://example.com/2', content: 'second' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  const search = createTavilySearch({ apiKey: 'test-key', fetch: fetchStub })
  const results = await search('harness', 2)
  assert.deepEqual(results, [
    { title: 'One', url: 'https://example.com/1', snippet: 'first' },
    { title: 'Two', url: 'https://example.com/2', snippet: 'second' },
  ])
  assert.equal(captured?.url, 'https://api.tavily.com/search')
  assert.equal(captured?.init.method, 'POST')
  const body = JSON.parse(String(captured?.init.body)) as Record<string, unknown>
  assert.equal(body.api_key, 'test-key')
  assert.equal(body.query, 'harness')
  assert.equal(body.max_results, 2)
})

test('2) 没有 key 时第一次调用失败', async () => {
  const previous = process.env.TAVILY_API_KEY
  delete process.env.TAVILY_API_KEY
  try {
    const search = createTavilySearch()
    await assert.rejects(() => search('x', 1), /TAVILY_API_KEY is not set/)
  } finally {
    if (previous !== undefined) process.env.TAVILY_API_KEY = previous
  }
})

test('3) 非 2xx 返回明确错误', async () => {
  const fetchStub = (async () => new Response('nope', { status: 401 })) as typeof fetch
  const search = createTavilySearch({ apiKey: 'k', fetch: fetchStub })
  await assert.rejects(() => search('x', 1), /HTTP 401/)
})
