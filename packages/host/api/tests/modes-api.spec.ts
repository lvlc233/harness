/**
 * 模式入口的 API 契约：`GET /api/modes`、`GET /api/modes/:id`、
 * `POST /api/modes/validate`、`POST /api/modes`、`DELETE /api/modes/:id`，
 * 以及会话创建/状态里的 `mode`。
 *
 * 这里只验证 wire 形状与路由分发：模式文件的读写由宿主实现（apps/web 用
 * `@new-harness/mode`），本测试用一组记录调用的回调代替。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { AgentMode, Harness } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import { createHarnessApi } from '../src/index.ts'
import type { HarnessApiOptions, ModeDetailPayload } from '../src/index.ts'

/** 固定回复的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'API OK' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

const CHAT_MODE = {
  id: 'chat',
  description: 'single inference',
  capabilities: { model: { required: true } },
  organization: { kind: 'single' },
} as unknown as AgentMode

/**
 * 启动 harness 与 API server。
 * @param extra - 额外 API 选项（模式回调与 switchSession）。
 * @returns 地址、harness 与关闭函数。
 */
async function boot(extra: Partial<HarnessApiOptions> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-modes-api-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-modes-api-home-'))
  const harness: Harness = await createHarness({ cwd, home, llmFactory: factory })
  const api = createHarnessApi({ harness, ...extra })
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

/**
 * 发一个 JSON 请求。
 * @param url - 目标地址。
 * @param method - HTTP 方法。
 * @param body - 可选 JSON 请求体。
 * @returns 状态码与解析后的响应体。
 */
async function request(
  url: string,
  method: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method,
    ...(body === undefined ? {} : {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

test('1) GET /api/modes 与 GET /api/modes/:id：列表只有 id/描述/builtin，详情带 mode 与 content', async () => {
  const detail: ModeDetailPayload = { mode: CHAT_MODE, builtin: true, content: '---\nid: chat\n---\n' }
  const host = await boot({
    listModes: async () => [{ id: 'chat', description: 'single inference', builtin: true }],
    readMode: async (id) => (id === 'chat' ? detail : undefined),
  })
  try {
    const list = await request(`${host.url}/api/modes`, 'GET')
    assert.equal(list.status, 200)
    assert.deepEqual(list.body, { modes: [{ id: 'chat', description: 'single inference', builtin: true }] })

    const one = await request(`${host.url}/api/modes/chat`, 'GET')
    assert.equal(one.status, 200)
    assert.deepEqual(one.body, { mode: CHAT_MODE, builtin: true, content: detail.content })

    const missing = await request(`${host.url}/api/modes/missing`, 'GET')
    assert.equal(missing.status, 404)
    assert.match(String(missing.body.error), /not found/)
  } finally {
    await host.close()
  }
})

test('2) POST /api/modes/validate：通过回 { ok, mode }，不合法回 400 { ok:false, error }', async () => {
  const host = await boot({
    validateMode: (id, content) => {
      if (!content.startsWith('---')) throw new Error(`mode "${id}": missing front matter`)
      return CHAT_MODE
    },
  })
  try {
    const ok = await request(`${host.url}/api/modes/validate`, 'POST', { id: 'chat', content: '---\nid: chat\n---\n' })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.ok, true)
    assert.deepEqual(ok.body.mode, CHAT_MODE)

    const invalid = await request(`${host.url}/api/modes/validate`, 'POST', { id: 'chat', content: 'nope' })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.ok, false)
    assert.match(String(invalid.body.error), /missing front matter/)

    const badBody = await request(`${host.url}/api/modes/validate`, 'POST', { content: '---\n---\n' })
    assert.equal(badBody.status, 400)
    assert.match(String(badBody.body.error), /id must be a non-empty string/)
  } finally {
    await host.close()
  }
})

test('3) POST /api/modes 写入、DELETE /api/modes/:id 删除并如实报告 deleted', async () => {
  const saved: Array<{ id: string; content: string }> = []
  const deleted: string[] = []
  const host = await boot({
    saveMode: async (id, content) => {
      saved.push({ id, content })
      return CHAT_MODE
    },
    deleteMode: async (id) => {
      deleted.push(id)
      return id === 'chat'
    },
  })
  try {
    const created = await request(`${host.url}/api/modes`, 'POST', { id: 'chat', content: '---\nid: chat\n---\n' })
    assert.equal(created.status, 200)
    assert.deepEqual(created.body, { mode: CHAT_MODE })
    assert.deepEqual(saved, [{ id: 'chat', content: '---\nid: chat\n---\n' }])

    const removed = await request(`${host.url}/api/modes/chat`, 'DELETE')
    assert.equal(removed.status, 200)
    assert.deepEqual(removed.body, { deleted: true })
    const missing = await request(`${host.url}/api/modes/missing`, 'DELETE')
    assert.deepEqual(missing.body, { deleted: false })
    assert.deepEqual(deleted, ['chat', 'missing'])
  } finally {
    await host.close()
  }
})

test('4) POST /api/session 携带 mode；GET /api/session 与 GET /api/sessions 报告 mode id', async () => {
  const targets: Array<{ sessionId?: string; mode?: string }> = []
  const host = await boot({
    switchSession: async (target) => {
      targets.push(target)
      return { sessionId: 's-1' }
    },
    listSessions: async () => [{ id: 's-1', updatedAt: Date.now(), mode: 'react' }],
  })
  try {
    const current = await request(`${host.url}/api/session`, 'GET')
    assert.equal(current.body.mode, host.harness.mode.id)

    const switched = await request(`${host.url}/api/session`, 'POST', { mode: 'chat' })
    assert.equal(switched.status, 200)
    assert.deepEqual(targets, [{ mode: 'chat' }])

    const sessions = await request(`${host.url}/api/sessions`, 'GET')
    const rows = sessions.body.sessions as Array<{ id: string; mode?: string }>
    assert.equal(rows[0]?.mode, 'react')

    // 空串不是合法模式 id：路由自己拒绝，不下发给宿主。
    const empty = await request(`${host.url}/api/session`, 'POST', { mode: '' })
    assert.equal(empty.status, 400)
    assert.match(String(empty.body.error), /mode must be a non-empty string/)
  } finally {
    await host.close()
  }
})
