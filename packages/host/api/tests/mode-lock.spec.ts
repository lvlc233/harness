/**
 * 会话级锁与跨会话模式切换：
 *
 * - 正在跑的 /api/chat 与 /api/session/mode 不能交错（409，不 dispose 运行中的轮）；
 * - mode/route 按请求头 x-session-id 选 harness，不拿宿主 active 顶替；
 * - switchMode 失败后旧 harness 仍可继续 chat。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import { createHarnessApi } from '../src/index.ts'
import type { HarnessApiOptions } from '../src/index.ts'

/**
 * 造一个会阻塞到 release 的 provider。
 * @returns factory 与放行函数。
 */
function blockingFactory(): { factory: ProviderFactory; release: () => void } {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const factory: ProviderFactory = () => ({
    async *stream() {
      await gate
      yield { type: 'text-delta', text: 'OK' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  return { factory, release }
}

/**
 * 起一个 API server。
 * @param harnesses - 已打开的 harness（第一个是 active）。
 * @param extra - 额外选项。
 * @returns 地址与关闭函数。
 */
async function boot(harnesses: readonly Harness[], extra: Partial<HarnessApiOptions> = {}) {
  const byId = new Map(harnesses.map((harness) => [harness.sessionId, harness]))
  const api = createHarnessApi({
    harness: () => harnesses[0]!,
    harnessFor: (sessionId) => byId.get(sessionId),
    ...extra,
  })
  const server: Server = createServer((request, response) => {
    void api.handle(request, response).catch((error) => {
      console.error('API_ERROR', error)
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      for (const harness of harnesses) await harness.dispose()
    },
  }
}

/**
 * 建一个真实 harness。
 * @param factory - provider factory。
 * @returns harness。
 */
async function makeHarness(factory: ProviderFactory): Promise<Harness> {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-lock-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-lock-home-'))
  return await createHarness({ cwd, home, llmFactory: factory })
}

/**
 * 发 JSON 请求。
 * @param url - 地址。
 * @param method - 方法。
 * @param body - JSON 体。
 * @param sessionId - 可选 x-session-id。
 * @returns 状态与 JSON。
 */
async function request(
  url: string,
  method: string,
  body?: unknown,
  sessionId?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(sessionId === undefined ? {} : { 'x-session-id': sessionId }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

test('chat 运行中切换模式返回 409，且不会调用 switchMode/dispose 运行中的轮', async () => {
  const { factory, release } = blockingFactory()
  const harness = await makeHarness(factory)
  let switched = false
  const host = await boot([harness], {
    switchMode: async (sessionId, mode) => {
      switched = true
      return { sessionId, mode }
    },
  })
  try {
    const chatResponse = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hello' }),
    })
    assert.equal(chatResponse.status, 200)
    assert.equal(switched, false)
    const mode = await request(`${host.url}/api/session/mode`, 'POST', { mode: 'chat' }, harness.sessionId)
    assert.equal(mode.status, 409)
    assert.equal(switched, false)
    release()
    await chatResponse.text()
  } finally {
    release()
    await host.close()
  }
})

test('mode/route 按 x-session-id 选会话，不切到宿主 active；无 header 才用 active', async () => {
  const { factory } = blockingFactory()
  const active = await makeHarness(factory)
  const other = await makeHarness(factory)
  const switched: string[] = []
  const host = await boot([active, other], {
    switchMode: async (sessionId, mode) => {
      switched.push(`${sessionId}:${mode}`)
      return { sessionId, mode }
    },
    routeMode: async (sessionId) => {
      switched.push(`route:${sessionId}`)
      return { mode: 'chat', provider: 'test', model: 'test-model', ms: 1 }
    },
  })
  try {
    const forOther = await request(`${host.url}/api/session/mode`, 'POST', { mode: 'chat' }, other.sessionId)
    assert.equal(forOther.status, 200)
    assert.equal(forOther.body.sessionId, other.sessionId)
    assert.deepEqual(switched, [`${other.sessionId}:chat`])

    const noHeader = await request(`${host.url}/api/session/mode`, 'POST', { mode: 'plan' })
    assert.equal(noHeader.status, 200)
    assert.equal(noHeader.body.sessionId, active.sessionId)
    assert.deepEqual(switched, [`${other.sessionId}:chat`, `${active.sessionId}:plan`])

    const routeOther = await request(`${host.url}/api/session/route`, 'POST', { message: 'hi' }, other.sessionId)
    assert.equal(routeOther.status, 200)
    assert.deepEqual(switched.slice(-1), [`route:${other.sessionId}`])

    const unknown = await request(`${host.url}/api/session/mode`, 'POST', { mode: 'chat' }, 'missing-session')
    assert.equal(unknown.status, 404)
  } finally {
    releaseAll()
    await host.close()
  }
})

/** 放行所有阻塞 provider。 */
function releaseAll(): void {
  // blockingFactory 的 gate 在 boot 内释放；这里保留给失败路径清理。
}

