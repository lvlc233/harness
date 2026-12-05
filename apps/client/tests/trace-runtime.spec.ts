/**
 * 轨迹 runtime 的契约：`readHarnessTrace()` 走 `GET /api/trace`，省略会话时
 * 不带查询串，显式会话做 URL 编码；404/500 按服务端 error 文本抛出。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

/** 一次 fetch 调用。 */
interface Call {
  readonly path: string
  readonly search: string
  readonly method: string
}

/**
 * 装 location + fetch 桩并动态加载 runtime。
 * @param respond - 按调用返回 Response。
 * @returns runtime、调用记录与还原函数。
 */
async function loadRuntime(respond: (call: Call) => Response): Promise<{
  readonly runtime: typeof import('@new-harness/client-ui-core/harness-runtime')
  readonly calls: Call[]
  readonly restore: () => void
}> {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'location', { value: { search: '' }, configurable: true, writable: true })
  const previousFetch = globalThis.fetch
  const calls: Call[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const text = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const parsed = new URL(text, 'http://127.0.0.1:1')
    const call: Call = { path: parsed.pathname, search: parsed.search, method: init?.method ?? 'GET' }
    calls.push(call)
    return respond(call)
  }) as typeof fetch
  const runtime = await import('@new-harness/client-ui-core/harness-runtime')
  return {
    runtime,
    calls,
    restore: () => {
      globalThis.fetch = previousFetch
      if (previousLocation === undefined) delete (globalThis as Record<string, unknown>).location
      else Object.defineProperty(globalThis, 'location', previousLocation)
    },
  }
}

/**
 * 造 JSON 响应。
 * @param status - HTTP 状态。
 * @param body - JSON 载荷。
 * @returns Response。
 */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

test('1) 省略 sessionId 走 /api/trace；显式 id 做 URL 编码', async () => {
  const loaded = await loadRuntime(() => json(200, {
    schemaVersion: 1,
    sessionId: 's/1',
    trace: [],
  }))
  try {
    await loaded.runtime.readHarnessTrace()
    await loaded.runtime.readHarnessTrace('s/1')
    assert.deepEqual(loaded.calls.map((call) => `${call.method} ${call.path}${call.search}`), [
      'GET /api/trace',
      'GET /api/trace?sessionId=s%2F1',
    ])
  } finally {
    loaded.restore()
  }
})

test('2) 载荷透传；404 抛出服务端错误', async () => {
  const payload = {
    schemaVersion: 1,
    sessionId: 's1',
    trace: [{
      id: 'turn-1',
      name: 'Turn 1',
      kind: 'turn',
      startSeq: 0,
      startAt: 1,
      endAt: 2,
      durationMs: 1,
      status: 'ok',
      attributes: {},
      turn: 1,
      steps: [],
      toolCount: 0,
      modelCalls: 0,
    }],
  }
  let status = 200
  const loaded = await loadRuntime(() => status === 200 ? json(200, payload) : json(status, { error: 'session "s1" not found' }))
  try {
    assert.deepEqual(await loaded.runtime.readHarnessTrace('s1'), payload)
    status = 404
    await assert.rejects(() => loaded.runtime.readHarnessTrace('s1'), /not found/)
  } finally {
    loaded.restore()
  }
})
