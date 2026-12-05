/**
 * 会话搜索 API 的契约测试：q/limit 校验、回调调用与结果透传。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { createHarness } from '@new-harness/base'
import { createHarnessApi } from '../src/index.ts'

/**
 * 建一个最小 harness 与 API server。
 * @param search - 搜索回调。
 * @returns 地址与关闭函数。
 */
async function boot(search: (query: string, options: { limit?: number }) => Promise<unknown>) {
  const harness = await createHarness()
  const api = createHarnessApi({ harness, searchSessions: search })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.dispose()
    },
  }
}

test('1) GET /api/sessions/search 校验 q/limit 并透传结果', async () => {
  const calls: Array<{ query: string; options: { limit?: number } }> = []
  const host = await boot(async (query, options) => {
    calls.push({ query, options })
    return [{ sessionId: 's1', title: 'Alpha', matches: [{ seq: 0, type: 'user', snippet: 'needle' }] }]
  })
  try {
    const empty = await fetch(`${host.url}/api/sessions/search`)
    assert.equal(empty.status, 400)
    const badLimit = await fetch(`${host.url}/api/sessions/search?q=x&limit=0`)
    assert.equal(badLimit.status, 400)
    const ok = await fetch(`${host.url}/api/sessions/search?q=needle&limit=3`)
    assert.equal(ok.status, 200)
    const body = await ok.json() as {
      query: string
      limit: number
      results: Array<{ sessionId: string; matches: unknown[] }>
    }
    assert.equal(body.query, 'needle')
    assert.equal(body.limit, 3)
    assert.equal(body.results[0]?.sessionId, 's1')
    assert.equal(body.results[0]?.matches.length, 1)
    assert.deepEqual(calls, [{ query: 'needle', options: { limit: 3 } }])
  } finally {
    await host.close()
  }
})

test('2) 没有 q 时缺省为空串；搜索回调抛错映射 400', async () => {
  const host = await boot(async () => { throw new Error('boom') })
  try {
    const missing = await fetch(`${host.url}/api/sessions/search?q=`)
    assert.equal(missing.status, 400)
    const failed = await fetch(`${host.url}/api/sessions/search?q=x`)
    assert.equal(failed.status, 400)
    assert.match((await failed.json() as { error: string }).error, /boom/)
  } finally {
    await host.close()
  }
})
