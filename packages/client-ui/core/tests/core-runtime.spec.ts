/**
 * core 数据层契约：模式/插件/任务的 wire 形状、错误保留与“缺字段不猜”。
 *
 * 不启动真实服务：用 fetch 替身喂响应，断言请求路径、请求体与解析结果；
 * 服务端消息必须原样抛出，列表非数组/行缺字段必须失败，不能当空列表。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

// 运行时读 location.search，store 初始化读 localStorage/window；Node 里补最小替身。
const scope = globalThis as unknown as Record<string, unknown>
scope.location ??= { search: '' }
scope.window ??= { addEventListener() {}, innerWidth: 1280, setTimeout, clearTimeout }
scope.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }

const runtime = await import('@new-harness/client-ui-core/harness-runtime')
const { useUIStore } = await import('@new-harness/client-ui-core/store')

/** 一次被拦截的请求。 */
interface Captured {
  /** 完整 URL。 */
  url: string
  /** HTTP 方法。 */
  method: string
  /** JSON 请求体；没有时省略。 */
  body?: unknown
}

/**
 * 用固定响应替换全局 fetch。
 * @param handler - 按请求给出状态码与响应体。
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

/** 一行最小模式。 */
const CHAT_MODE = {
  id: 'chat',
  capabilities: { model: { required: true } },
  organization: { kind: 'single' },
}

test('1) listModes 要求每行带 builtin，不再按内置 id 猜', async () => {
  const missing = intercept(() => ({ body: { modes: [{ id: 'react' }] } }))
  try {
    await assert.rejects(() => runtime.listModes(), /builtin/)
  } finally {
    missing.restore()
  }

  const listed = intercept(() => ({
    body: {
      modes: [
        { id: 'react', builtin: true, routable: true },
        { id: 'review', description: '审查', builtin: false, routable: false },
      ],
    },
  }))
  try {
    assert.deepEqual(await runtime.listModes(), [
      { id: 'react', builtin: true, routable: true },
      { id: 'review', description: '审查', builtin: false, routable: false },
    ])
  } finally {
    listed.restore()
  }

  const broken = intercept(() => ({ body: { modes: 'nope' } }))
  try {
    await assert.rejects(() => runtime.listModes(), /没有返回模式列表/)
  } finally {
    broken.restore()
  }
})

test('2) readMode 返回扁平 ModeDetail；缺 content 直接抛错，不自造全文', async () => {
  const ok = intercept(() => ({
    body: {
      builtin: false,
      content: '---\nid: review\n---\n',
      mode: {
        id: 'review',
        description: '审查',
        prompt: 'Review.',
        capabilities: { model: { required: true }, tools: { required: false }, bogus: { required: true } },
        organization: {
          kind: 'sequence',
          phases: [
            { id: 'plan', organization: 'single' },
            { id: 'execute', organization: { kind: 'tool-loop' } },
          ],
        },
      },
    },
  }))
  try {
    const detail = await runtime.readMode('review')
    assert.equal(detail.id, 'review')
    assert.equal(detail.builtin, false)
    assert.equal(detail.content, '---\nid: review\n---\n')
    // 未知能力类型被忽略，不会混进模式契约。
    assert.deepEqual(Object.keys(detail.capabilities).sort(), ['model', 'tools'])
    assert.deepEqual(detail.organization, {
      kind: 'sequence',
      phases: [
        { id: 'plan', organization: { kind: 'single' } },
        { id: 'execute', organization: { kind: 'tool-loop' } },
      ],
    })
  } finally {
    ok.restore()
  }

  const noContent = intercept(() => ({ body: { builtin: true, mode: CHAT_MODE } }))
  try {
    await assert.rejects(() => runtime.readMode('chat'), /没有返回模式 chat 的文件正文/)
  } finally {
    noContent.restore()
  }

  const noBuiltin = intercept(() => ({ body: { content: '---\nid: chat\n---\n', mode: CHAT_MODE } }))
  try {
    await assert.rejects(() => runtime.readMode('chat'), /builtin/)
  } finally {
    noBuiltin.restore()
  }
})

test('3) listPlugins 只投影服务端给过的字段，permissions 缺失就省略', async () => {
  const listed = intercept(() => ({
    body: {
      plugins: [
        {
          name: '@local/hello',
          version: '1.0.0',
          status: 'loaded',
          description: '打招呼',
          dependencies: { 'left-pad': '^1' },
          permissions: { tools: ['read_file', ''] },
        },
        { name: 'broken', status: 'failed', error: 'boom' },
      ],
    },
  }))
  try {
    const plugins = await runtime.listPlugins()
    assert.equal(listed.calls[0]?.url, '/api/plugins')
    assert.deepEqual(plugins[0], {
      name: '@local/hello',
      version: '1.0.0',
      status: 'loaded',
      description: '打招呼',
      dependencies: { 'left-pad': '^1' },
      permissions: { tools: ['read_file'] },
    })
    assert.deepEqual(plugins[1], { name: 'broken', status: 'failed', error: 'boom' })
    assert.equal('permissions' in (plugins[1] ?? {}), false)
  } finally {
    listed.restore()
  }

  const broken = intercept(() => ({ body: { plugins: {} } }))
  try {
    await assert.rejects(() => runtime.listPlugins(), /没有返回插件列表/)
  } finally {
    broken.restore()
  }

  const badRow = intercept(() => ({ body: { plugins: [{ version: '1' }] } }))
  try {
    await assert.rejects(() => runtime.listPlugins(), /缺少 name/)
  } finally {
    badRow.restore()
  }
})

test('4) 插件动作走 install/remove/reload/enable|disable，失败保留服务端消息', async () => {
  const ok = intercept(() => ({ body: {} }))
  try {
    await runtime.installPlugin(' C:\\plugins\\hello ')
    await runtime.removePlugin('@local/hello')
    await runtime.reloadPlugin('@local/hello')
    await runtime.setPluginEnabled('@local/hello', true)
    await runtime.setPluginEnabled('@local/hello', false)
    assert.deepEqual(ok.calls.map((call) => `${call.method} ${call.url}`), [
      'POST /api/plugins/install',
      'POST /api/plugins/remove',
      'POST /api/plugins/reload',
      'POST /api/plugins/enable',
      'POST /api/plugins/disable',
    ])
    assert.deepEqual(ok.calls[0]?.body, { path: 'C:\\plugins\\hello' })
    assert.deepEqual(ok.calls[1]?.body, { name: '@local/hello' })
  } finally {
    ok.restore()
  }

  await assert.rejects(() => runtime.installPlugin('   '), /需要本地目录路径/)

  const failed = intercept(() => ({ status: 400, body: { error: 'plugin directory not found' } }))
  try {
    await assert.rejects(() => runtime.installPlugin('C:\\missing'), /plugin directory not found/)
  } finally {
    failed.restore()
  }
})

test('5) listTasks 保留 available 事实；非数组/坏行失败', async () => {
  const available = intercept(() => ({
    body: {
      schemaVersion: 1,
      available: true,
      tasks: [
        {
          id: 't1',
          kind: 'shell',
          title: '跑测试',
          instruction: 'npm test',
          status: 'running',
          attempts: 1,
          history: [{ attempt: 1, status: 'running', jobId: 'j1', startedAt: 1 }],
          createdAt: 1,
          updatedAt: 2,
          jobId: 'j1',
        },
      ],
    },
  }))
  try {
    const payload = await runtime.listTasks()
    assert.equal(available.calls[0]?.url, '/api/tasks')
    assert.equal(payload.available, true)
    assert.equal(payload.tasks[0]?.history[0]?.jobId, 'j1')
  } finally {
    available.restore()
  }

  const none = intercept(() => ({ body: { schemaVersion: 1, available: false, tasks: [] } }))
  try {
    const payload = await runtime.listTasks()
    assert.equal(payload.available, false)
    assert.deepEqual(payload.tasks, [])
  } finally {
    none.restore()
  }

  const missing = intercept(() => ({ body: { schemaVersion: 1, available: true } }))
  try {
    await assert.rejects(() => runtime.listTasks(), /没有返回任务列表/)
  } finally {
    missing.restore()
  }

  const badRow = intercept(() => ({
    body: {
      schemaVersion: 1,
      available: true,
      tasks: [{ id: 't1', kind: 'shell', title: 'x', instruction: 'y', status: 'nope', attempts: 0, history: [], createdAt: 1, updatedAt: 2 }],
    },
  }))
  try {
    await assert.rejects(() => runtime.listTasks(), /形状不完整/)
  } finally {
    badRow.restore()
  }
})

test('6) 任务动作打 /tasks/<id>/start|retry|cancel；409 原文抛出', async () => {
  const task = {
    id: 't1',
    kind: 'shell',
    title: '跑测试',
    instruction: 'npm test',
    status: 'running',
    attempts: 1,
    history: [{ attempt: 1, status: 'running' }],
    createdAt: 1,
    updatedAt: 2,
  }
  const ok = intercept(() => ({ body: { task } }))
  try {
    assert.equal((await runtime.startTask('t1')).status, 'running')
    assert.equal((await runtime.retryTask('t1')).id, 't1')
    assert.equal((await runtime.cancelTask('t1')).id, 't1')
    assert.deepEqual(ok.calls.map((call) => `${call.method} ${call.url}`), [
      'POST /api/tasks/t1/start',
      'POST /api/tasks/t1/retry',
      'POST /api/tasks/t1/cancel',
    ])
  } finally {
    ok.restore()
  }

  const conflict = intercept(() => ({ status: 409, body: { error: 'task is not pending' } }))
  try {
    await assert.rejects(() => runtime.startTask('t1'), /task is not pending/)
  } finally {
    conflict.restore()
  }
})

test('7) store.refreshModes 区分 loaded/error，不用空列表冒充成功', async () => {
  const ok = intercept(() => ({ body: { modes: [{ id: 'chat', builtin: true, routable: true }] } }))
  try {
    await useUIStore.getState().refreshModes()
    const state = useUIStore.getState()
    assert.equal(state.modesLoaded, true)
    assert.equal(state.modesError, undefined)
    assert.deepEqual(state.modes, [{ id: 'chat', builtin: true, routable: true }])
  } finally {
    ok.restore()
  }

  const failed = intercept(() => ({ status: 500, body: { error: 'modes directory unreadable' } }))
  try {
    await useUIStore.getState().refreshModes()
    const state = useUIStore.getState()
    assert.equal(state.modesLoaded, true)
    assert.match(state.modesError ?? '', /modes directory unreadable/)
    // 失败不黑掉旧列表，但错误必须可读。
    assert.deepEqual(state.modes, [{ id: 'chat', builtin: true, routable: true }])
  } finally {
    failed.restore()
  }
})
