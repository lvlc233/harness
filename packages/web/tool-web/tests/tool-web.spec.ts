/**
 * 网络工具的契约测试：HTML 转文本、协议校验、搜索 provider 与缺省不注册。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountWebTools } from '../src/index.ts'

/**
 * 起一个本地 HTTP 服务。
 * @returns 服务、端口与关闭函数。
 */
async function serve() {
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end('<html><body><h1>Hi</h1><script>bad()</script><p>Hello &amp; bye</p></body></html>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}/`,
    close: async () => { await new Promise<void>((resolve) => server.close(() => resolve())) },
  }
}

/**
 * 挂载工具并返回执行器。
 * @param options - 传给 mountWebTools 的选项。
 * @returns context 与执行器。
 */
async function boot(options: Parameters<typeof mountWebTools>[1] = {}) {
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountWebTools(ctx, options)
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, run }
}

test('1) fetch_url 取回 HTML 并转成纯文本', async () => {
  const site = await serve()
  const { ctx, run } = await boot()
  const result = await run('fetch_url', { url: site.url })
  assert.equal(result.isError, false)
  assert.match(result.content, /HTTP 200/)
  assert.match(result.content, /Hi/)
  assert.match(result.content, /Hello & bye/)
  assert.doesNotMatch(result.content, /bad\(\)/)
  await ctx.fiber.dispose()
  await site.close()
})

test('2) 非 http(s) 协议被拒绝', async () => {
  const { ctx, run } = await boot()
  const result = await run('fetch_url', { url: 'file:///etc/passwd' })
  assert.equal(result.isError, true)
  assert.match(result.content, /unsupported protocol/)
  await ctx.fiber.dispose()
})

test('3) 提供 search 时注册 web_search 并格式化结果，limit 不被静默压缩', async () => {
  const limits: number[] = []
  const { ctx, run } = await boot({
    search: async (query, limit) => {
      limits.push(limit)
      return [{ title: `result for ${query}`, url: `https://example.com/${limit}`, snippet: 'snippet' }]
    },
  })
  const result = await run('web_search', { query: 'harness', limit: 20 })
  assert.equal(result.isError, false)
  assert.match(result.content, /result for harness/)
  assert.match(result.content, /https:\/\/example.com\/20/)
  assert.deepEqual(limits, [20])
  await ctx.fiber.dispose()
})

test('4) 不提供 search 时 web_search 不存在', async () => {
  const { ctx, run } = await boot()
  const result = await run('web_search', { query: 'harness' })
  assert.equal(result.isError, true)
  assert.match(result.content, /unknown tool/)
  await ctx.fiber.dispose()
})
