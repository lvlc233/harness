/**
 * SearXNG 后端的契约测试：URL/查询、结果映射、缺地址与 HTTP 错误。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSearxngSearch } from '../src/index.ts'

test('1) 请求 JSON 接口并映射结果', async () => {
  let captured: string | undefined
  const fetchStub = (async (url: string) => {
    captured = String(url)
    return new Response(JSON.stringify({
      results: [
        { title: 'One', url: 'https://example.com/1', content: 'first' },
        { title: 'Two', url: 'https://example.com/2', snippet: 'second' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const search = createSearxngSearch({ baseUrl: 'http://localhost:8888/', fetch: fetchStub })
  const results = await search('harness test', 5)
  assert.deepEqual(results, [
    { title: 'One', url: 'https://example.com/1', snippet: 'first' },
    { title: 'Two', url: 'https://example.com/2', snippet: 'second' },
  ])
  assert.match(captured ?? '', /^http:\/\/localhost:8888\/search\?q=harness%20test&format=json$/)
})

test('2) 没有地址时第一次调用失败', async () => {
  const previous = process.env.SEARXNG_URL
  delete process.env.SEARXNG_URL
  try {
    const search = createSearxngSearch()
    await assert.rejects(() => search('x', 1), /SEARXNG_URL is not set/)
  } finally {
    if (previous !== undefined) process.env.SEARXNG_URL = previous
  }
})

test('3) 非 2xx 与 limit 截断', async () => {
  const failing = createSearxngSearch({
    baseUrl: 'http://x',
    fetch: (async () => new Response('nope', { status: 500 })) as typeof fetch,
  })
  await assert.rejects(() => failing('x', 1), /HTTP 500/)

  const many = createSearxngSearch({
    baseUrl: 'http://x',
    fetch: (async () => new Response(JSON.stringify({
      results: [
        { title: 'a', url: 'u1', content: '' },
        { title: 'b', url: 'u2', content: '' },
        { title: 'c', url: 'u3', content: '' },
      ],
    }), { status: 200 })) as typeof fetch,
  })
  assert.equal((await many('x', 2)).length, 2)
})
