/**
 * host API 的契约测试：会话/轮次查询、status/models/history、tree/file、chat SSE、附件与鉴权。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import { createApprovalBroker, createHarnessApi } from '../src/index.ts'
import type { HarnessApiOptions } from '../src/index.ts'

/** 固定回复的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'API OK' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/**
 * 启动 harness 与 API server。
 * @param authorize - 可选鉴权。
 * @param extra - 额外 API 选项（status/models/tree/file 等）。
 * @returns 地址、harness 与关闭函数。
 */
async function boot(
  authorize?: (request: IncomingMessage) => boolean,
  extra: Partial<HarnessApiOptions> = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-api-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-api-home-'))
  const harness: Harness = await createHarness({ cwd, home, llmFactory: factory })
  const api = createHarnessApi({ harness, ...extra, ...(authorize === undefined ? {} : { authorize }) })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    harness,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.dispose()
    },
  }
}

test('1) 会话、轮次与 chat SSE', async () => {
  const host = await boot()
  try {
    const session = await (await fetch(`${host.url}/api/session`)).json() as { sessionId: string }
    assert.equal(session.sessionId, host.harness.sessionId)

    const before = await (await fetch(`${host.url}/api/turns`)).json() as { turns: unknown[] }
    assert.deepEqual(before.turns, [])

    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    const body = await chat.text()
    assert.match(body, /event: delta/)
    assert.match(body, /API OK/)
    assert.match(body, /event: done/)

    const after = await (await fetch(`${host.url}/api/turns`)).json() as {
      turns: Array<{ outcome: string; reply: string }>
    }
    assert.equal(after.turns.length, 1)
    assert.equal(after.turns[0]?.outcome, 'completed')
    assert.equal(after.turns[0]?.reply, 'API OK')
  } finally {
    await host.close()
  }
})

test('2) 鉴权边界', async () => {
  const host = await boot((request) => request.headers.authorization === 'Bearer secret')
  try {
    assert.equal((await fetch(`${host.url}/api/session`)).status, 401)
    const authorized = await fetch(`${host.url}/api/session`, {
      headers: { authorization: 'Bearer secret' },
    })
    assert.equal(authorized.status, 200)
  } finally {
    await host.close()
  }
})

test('3) approval broker 挂起、回应与拒绝全部', async () => {
  const broker = createApprovalBroker()
  const prompts: Array<{ id: string; command: string; sessionId?: string }> = []
  const off = broker.onPrompt((prompt) => prompts.push(prompt))
  const pending = broker.ask({ kind: 'command', command: 'echo x', cwd: '.', sessionId: 's1' })
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.command, 'echo x')
  assert.equal(prompts[0]?.sessionId, 's1')
  // 重连方靠 pending() 拿回错过的提示；解决后立刻消失。
  assert.deepEqual(broker.pending().map((prompt) => prompt.id), [prompts[0]!.id])
  // 挂起项绑定了会话：不带会话或会话不符都不解决。
  assert.equal(broker.resolve(prompts[0]!.id, true), false)
  assert.equal(broker.resolve(prompts[0]!.id, true, 's2'), false)
  assert.equal(broker.pending().length, 1)
  assert.equal(broker.resolve(prompts[0]!.id, true, 's1'), true)
  assert.equal(broker.pending().length, 0)
  assert.equal(await pending, true)
  assert.equal(broker.resolve('missing', true), false)
  const pending2 = broker.ask({ kind: 'command', command: 'echo y', cwd: '.' })
  assert.equal(broker.pending().length, 1)
  broker.denyAll()
  assert.equal(broker.pending().length, 0)
  assert.equal(await pending2, false)
  off()
})

test('4) status、models 与 history 的载荷', async () => {
  const status = {
    schemaVersion: 1,
    sessionId: 's1',
    home: '/home',
    cwd: '/cwd',
    model: 'm',
    provider: 'p',
    accepting: true,
    closing: false,
    storageHealthy: true,
  } as const
  const models = {
    schemaVersion: 1,
    default: { model: 'm', provider: 'p' },
    primaryRoutes: [{ name: 'primary', model: 'm', provider: 'p' }],
  } as const
  const host = await boot(undefined, {
    status: () => status,
    models: () => models,
  })
  try {
    const statusResponse = await fetch(`${host.url}/api/status`)
    assert.equal(statusResponse.status, 200)
    assert.match(statusResponse.headers.get('content-type') ?? '', /application\/json/)
    assert.deepEqual(await statusResponse.json(), status)

    const modelsResponse = await fetch(`${host.url}/api/models`)
    assert.equal(modelsResponse.status, 200)
    assert.match(modelsResponse.headers.get('content-type') ?? '', /application\/json/)
    assert.deepEqual(await modelsResponse.json(), models)

    // history 直接投影宿主里这个会话的轮次：chat 打一轮，再读回来。
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    await chat.text()
    const history = await (await fetch(`${host.url}/api/history`)).json() as {
      turns: Array<{ turn: number; input: string; outcome: string; events: Array<{ type: string; data: unknown }> }>
    }
    assert.equal(history.turns.length, 1)
    assert.equal(history.turns[0]?.turn, 1)
    assert.equal(history.turns[0]?.input, 'hi')
    assert.equal(history.turns[0]?.outcome, 'completed')
    // 每轮带原始 record 事件切片：首尾是轮次边界，中间有模型回复。
    const types = history.turns[0]?.events.map((event) => event.type) ?? []
    assert.equal(types[0], 'turn/start')
    assert.equal(types[types.length - 1], 'turn/end')
    assert.ok(types.includes('assistant/message'))

    // 按 id 寻址：没打开的会话是 404，不拿当前会话的轮次冒充。
    const missing = await fetch(`${host.url}/api/history?sessionId=session-not-open`)
    assert.equal(missing.status, 404)
  } finally {
    await host.close()
  }
})

test('4b) models 的可选 providers、catalogError 与 llmWarnings 原样透传', async () => {
  const models = {
    schemaVersion: 1,
    default: { model: 'm', provider: 'p' },
    primaryRoutes: [{ name: 'primary', model: 'm', provider: 'p' }],
    providers: [{
      id: 'p',
      label: 'P',
      configured: false,
      error: 'invalid provider config',
      models: [{
        id: 'm',
        label: 'M',
        contextWindow: 128000,
        maxOutputTokens: 8192,
        reasoningEfforts: [{ id: 'high', label: 'High' }],
        inputModalities: ['text', 'image'],
        systemPromptUpdate: 'in-history',
      }],
      catalogError: 'provider "p" model discovery failed: boom',
    }],
    llmWarnings: ['llm.json: unknown provider "ghost"'],
  } as const
  const host = await boot(undefined, { models: () => models })
  try {
    const response = await fetch(`${host.url}/api/models`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), models)
  } finally {
    await host.close()
  }
})

test('4c) models 回调可以是异步函数，路由 await 后再响应', async () => {
  const host = await boot(undefined, {
    models: async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5))
      return {
        schemaVersion: 1 as const,
        default: { model: 'm', provider: 'p' },
        primaryRoutes: [{ name: 'primary', model: 'm', provider: 'p' }],
        providers: [{ id: 'p', configured: true, models: [] }],
      }
    },
  })
  try {
    const response = await fetch(`${host.url}/api/models`)
    assert.equal(response.status, 200)
    const payload = await response.json() as {
      providers: Array<{ id: string; configured: boolean; models: unknown[] }>
    }
    assert.deepEqual(payload.providers, [{ id: 'p', configured: true, models: [] }])
  } finally {
    await host.close()
  }
})

test('5) tree 与 file 的路径参数与错误映射', async () => {
  const seen: string[] = []
  const host = await boot(undefined, {
    tree: async (path) => {
      seen.push(path)
      if (path === 'missing') throw new Error('not a directory: missing')
      const prefix = path === '' ? '' : `${path}/`
      return {
        entries: [{ name: 'a.txt', path: `${prefix}a.txt`, directory: false, link: false }],
        truncated: false,
      }
    },
    file: async (path) => {
      if (path === '../escape.txt') throw new Error('path escapes cwd: ../escape.txt')
      return { text: `content of ${path}` }
    },
  })
  try {
    const root = await (await fetch(`${host.url}/api/tree`)).json() as {
      entries: Array<{ name: string; path: string; directory: boolean; link: boolean }>
      truncated: boolean
    }
    assert.deepEqual(root, {
      entries: [{ name: 'a.txt', path: 'a.txt', directory: false, link: false }],
      truncated: false,
    })

    const nested = await (await fetch(`${host.url}/api/tree?path=docs`)).json() as {
      entries: Array<{ path: string }>
    }
    assert.equal(nested.entries[0]?.path, 'docs/a.txt')

    const listed = await fetch(`${host.url}/api/tree?path=missing`)
    assert.equal(listed.status, 400)
    assert.match(((await listed.json()) as { error: string }).error, /not a directory/)

    const file = await (await fetch(`${host.url}/api/file?path=docs%2Fa.txt`)).json() as { text: string }
    assert.deepEqual(file, { text: 'content of docs/a.txt' })

    const escaped = await fetch(`${host.url}/api/file?path=..%2Fescape.txt`)
    assert.equal(escaped.status, 400)
    assert.match(((await escaped.json()) as { error: string }).error, /escapes/)

    assert.deepEqual(seen, ['', 'docs', 'missing'])
  } finally {
    await host.close()
  }
})

test('6) 未提供回调时不注册新路由', async () => {
  const host = await boot()
  try {
    for (const path of ['/api/status', '/api/models', '/api/tree', '/api/file']) {
      assert.equal((await fetch(`${host.url}${path}`)).status, 404, path)
    }
    // history 不在宿主回调之列：它投影 harness 自己的轮次，没会话历史时就是空数组。
    const history = await (await fetch(`${host.url}/api/history`)).json() as { turns: unknown[] }
    assert.deepEqual(history, { turns: [] })
  } finally {
    await host.close()
  }
})
