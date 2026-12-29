/**
 * 前端模式 API 与 `/api/modes` 契约对齐：路径、请求体（{ id, content }）、响应包裹
 * （`{ modes }` / `{ mode, builtin, content }` / `{ ok, mode }`）与会话 mode 字段。
 *
 * 不启动真实服务：M2 尚未落地时这组 mock 是前后端之间唯一的书面契约。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

const scope = globalThis as unknown as Record<string, unknown>
scope.location ??= { search: '' }
scope.window ??= { addEventListener() {}, innerWidth: 1280, setTimeout, clearTimeout }

const runtime = await import('@new-harness/client-ui-core/harness-runtime')

/** 一次被拦截的请求。 */
interface Captured {
  /** 完整 URL。 */
  url: string
  /** HTTP 方法。 */
  method: string
  /** JSON 请求体；不是 JSON 时省略。 */
  body?: unknown
}

/**
 * 用一个返回固定 JSON 的 fetch 替身换掉全局 fetch。
 * @param handler - 按 URL/方法给出响应。
 * @returns 捕获到的请求与还原函数。
 */
function intercept(handler: (request: Captured) => { status?: number; body: unknown }): {
  calls: Captured[]
  restore: () => void
} {
  const calls: Captured[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = init?.method ?? 'GET'
    let body: unknown
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body)
      } catch {
        body = init.body
      }
    }
    const request = { url, method, ...(body === undefined ? {} : { body }) }
    calls.push(request)
    const reply = handler(request)
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return { calls, restore: () => { globalThis.fetch = original } }
}

test('1) GET /api/modes 解析 id/说明/builtin/routable；服务端漏 builtin 直接报错', async () => {
  const { calls, restore } = intercept(() => ({
    body: {
      modes: [
        { id: 'chat', description: 'chat 模式', builtin: true, routable: true },
        { id: 'review', description: '自定义', builtin: false, routable: false },
      ],
    },
  }))
  try {
    const modes = await runtime.listModes()
    assert.equal(calls[0]?.url, '/api/modes')
    assert.deepEqual(modes, [
      { id: 'chat', description: 'chat 模式', builtin: true, routable: true },
      { id: 'review', description: '自定义', builtin: false, routable: false },
    ])
  } finally {
    restore()
  }

  const missingBuiltin = intercept(() => ({ body: { modes: [{ id: 'broken' }] } }))
  try {
    await assert.rejects(() => runtime.listModes(), /缺少 builtin/)
  } finally {
    missingBuiltin.restore()
  }

  const missingRoutable = intercept(() => ({ body: { modes: [{ id: 'broken', builtin: true }] } }))
  try {
    await assert.rejects(() => runtime.listModes(), /缺少 routable/)
  } finally {
    missingRoutable.restore()
  }
})

test('2) GET /api/modes/:id 读详情：mode/builtin/content 一起返回，路径编码 id；缺字段报错', async () => {
  const { calls, restore } = intercept(() => ({
    body: {
      builtin: false,
      content: '---\nid: review\ncapabilities:\n  model:\n    required: true\norganization: single\n---\n\nReview.\n',
      mode: {
        id: 'review',
        description: '只读审查',
        prompt: 'Review.',
        capabilities: { model: { required: true } },
        organization: { kind: 'single' },
      },
    },
  }))
  try {
    const detail = await runtime.readMode('review')
    assert.equal(calls[0]?.url, '/api/modes/review')
    assert.equal(detail.id, 'review')
    assert.equal(detail.builtin, false)
    assert.equal(detail.prompt, 'Review.')
    assert.match(detail.content, /^---\nid: review/)
    assert.deepEqual(detail.organization, { kind: 'single' })
  } finally {
    restore()
  }

  const missingContent = intercept(() => ({
    body: {
      mode: {
        id: 'review',
        capabilities: { model: { required: true } },
        organization: { kind: 'single' },
      },
    },
  }))
  try {
    await assert.rejects(() => runtime.readMode('review'), /文件正文/)
  } finally {
    missingContent.restore()
  }
})

test('3) 校验 POST /api/modes/validate 发 { id, content }，400 时把 error 变成问题', async () => {
  const ok = intercept(() => ({
    body: {
      ok: true,
      mode: {
        id: 'review',
        capabilities: { model: { required: true } },
        organization: { kind: 'single' },
      },
    },
  }))
  try {
    const validation = await runtime.validateMode('review', '---\nid: review\n')
    assert.equal(ok.calls[0]?.url, '/api/modes/validate')
    assert.equal(ok.calls[0]?.method, 'POST')
    assert.deepEqual(ok.calls[0]?.body, { id: 'review', content: '---\nid: review\n' })
    assert.equal(validation.ok, true)
    assert.equal(validation.mode?.id, 'review')
    assert.equal(validation.issues.length, 0)
  } finally {
    ok.restore()
  }

  const failed = intercept(() => ({ status: 400, body: { ok: false, error: 'id 与正文不一致' } }))
  try {
    const validation = await runtime.validateMode('review', '---\nid: other\n')
    assert.equal(validation.ok, false)
    assert.equal(validation.issues[0]?.message, 'id 与正文不一致')
  } finally {
    failed.restore()
  }
})

test('4) 保存 POST /api/modes 与删除 DELETE /api/modes/:id', async () => {
  const saved = intercept(() => ({ body: { mode: { id: 'review' } } }))
  try {
    await runtime.saveMode('review', '---\nid: review\n---\n')
    assert.equal(saved.calls[0]?.url, '/api/modes')
    assert.equal(saved.calls[0]?.method, 'POST')
    assert.deepEqual(saved.calls[0]?.body, { id: 'review', content: '---\nid: review\n---\n' })
  } finally {
    saved.restore()
  }

  const deleted = intercept(() => ({ body: { deleted: true } }))
  try {
    assert.equal(await runtime.deleteMode('review'), true)
    assert.equal(deleted.calls[0]?.url, '/api/modes/review')
    assert.equal(deleted.calls[0]?.method, 'DELETE')
  } finally {
    deleted.restore()
  }
})

test('5) 会话创建带 mode，会话列表读回 mode', async () => {
  const created = intercept(() => ({ body: { sessionId: 'session-1' } }))
  try {
    const detail = await runtime.createHarnessSession('workspace-1', '标题', 'react')
    assert.equal(created.calls[0]?.url, '/api/session')
    assert.deepEqual(created.calls[0]?.body, { mode: 'react' })
    assert.equal(detail.mode, 'react')
  } finally {
    created.restore()
  }

  const listed = intercept(() => ({
    body: {
      sessions: [
        { id: 'session-1', title: '带模式', updatedAt: Date.now(), mode: 'staged', hasMessages: true },
        { id: 'session-2', title: '默认会话', updatedAt: Date.now(), hasMessages: false },
        { id: 'broken', updatedAt: Date.now(), error: 'record could not be read' },
      ],
    },
  }))
  try {
    const sessions = await runtime.listHarnessSessions('workspace-1')
    assert.equal(sessions[0]?.mode, 'staged')
    assert.equal('mode' in (sessions[1] ?? {}), false)
    assert.equal(sessions[0]?.hasMessages, true)
    assert.equal(sessions[1]?.hasMessages, false)
    assert.equal(sessions[2]?.loadError, 'record could not be read')
    assert.equal('hasMessages' in (sessions[2] ?? {}), false)
  } finally {
    listed.restore()
  }
})
