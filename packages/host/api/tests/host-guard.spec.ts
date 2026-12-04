/**
 * API 的 Host allowlist 契约：loopback 部署只接受本机 Host 名，拦住 DNS rebinding。
 *
 * 用例用原始 `http.request` 而不是 `fetch`，因为需要伪造 `Host` 头：rebinding
 * 页面发来的请求就是 `Host: evil.com` + `Origin: http://evil.com` 的同源组合。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as rawRequest } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import { createHarnessApi } from '../src/index.ts'

/** 固定回复的 provider；这些用例不跑对话。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'host ok' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/**
 * 启动带 Host allowlist 的 API server。
 * @param requireLoopbackHost - 是否开启 loopback Host 限制。
 * @returns 端口、harness 与关闭函数。
 */
async function boot(requireLoopbackHost: boolean) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-host-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-host-home-'))
  const harness: Harness = await createHarness({ cwd, home, llmFactory: factory })
  const api = createHarnessApi({ harness, requireLoopbackHost })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    port,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.dispose()
    },
  }
}

/**
 * 用给定 Host 发一个请求。
 * @param port - 端口。
 * @param options - 方法、路径、头与 body。
 * @returns 状态码与响应文本。
 */
function call(port: number, options: { method?: string; path: string; host: string; origin?: string; json?: boolean }) {
  return new Promise<{ status: number; body: string }>((resolvePromise, reject) => {
    const body = options.json === true ? JSON.stringify({ id: 'x', allow: true }) : undefined
    const request = rawRequest({
      host: '127.0.0.1',
      port,
      method: options.method ?? 'GET',
      path: options.path,
      headers: {
        host: options.host,
        ...(options.origin === undefined ? {} : { origin: options.origin }),
        ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
      },
    }, (response) => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => { text += chunk })
      response.on('end', () => resolvePromise({ status: response.statusCode ?? 0, body: text }))
    })
    request.on('error', reject)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

test('1) DNS rebinding：外来 Host 与同源 Origin 一起发也被拒', async () => {
  const host = await boot(true)
  try {
    const read = await call(host.port, { path: '/api/session', host: 'evil.com', origin: 'http://evil.com' })
    assert.equal(read.status, 403)
    assert.match(read.body, /host not allowed/)

    const write = await call(host.port, {
      method: 'POST',
      path: '/api/approval',
      host: 'evil.com',
      origin: 'http://evil.com',
      json: true,
    })
    assert.equal(write.status, 403)
    assert.match(write.body, /host not allowed/)
  } finally {
    await host.close()
  }
})

test('2) 三种 loopback Host 都放行', async () => {
  const host = await boot(true)
  try {
    for (const name of [`127.0.0.1:${host.port}`, `localhost:${host.port}`, `[::1]:${host.port}`]) {
      const response = await call(host.port, { path: '/api/session', host: name })
      assert.equal(response.status, 200, `${name} 应放行`)
    }
  } finally {
    await host.close()
  }
})

test('3) 不开启 allowlist 时保持原行为（老宿主不受影响）', async () => {
  const host = await boot(false)
  try {
    const response = await call(host.port, { path: '/api/session', host: 'evil.com' })
    assert.equal(response.status, 200)
  } finally {
    await host.close()
  }
})
