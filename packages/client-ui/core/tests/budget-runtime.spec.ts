/**
 * 预算与用量按指定会话寻址，拒绝其他会话的响应。预算写 null 表示清除。
 *
 * `harness-runtime` 在模块加载时读 `location.search`，所以先装一个最小 location
 * 再动态 import；fetch 全量打桩，不碰真实网络。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

/** 一次 fetch 调用的记录。 */
interface Call {
  readonly path: string
  readonly method: string
  readonly sessionId: string | null
  readonly body?: unknown
}

/**
 * 装 location + fetch 桩，并动态加载 runtime。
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
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const parsed = new URL(url, 'http://127.0.0.1:1')
    const call: Call = {
      path: parsed.pathname,
      method: init?.method ?? 'GET',
      sessionId: new Headers(init?.headers).get('x-session-id'),
      ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
    }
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
 * 造一个 JSON 响应。
 * @param status - HTTP 状态码。
 * @param body - JSON 载荷。
 * @returns Response。
 */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

test('1) readSessionBudget：GET /api/session，读到 budget/usage', async () => {
  const loaded = await loadRuntime(() => json(200, {
    sessionId: 's1',
    budget: { maxTotalTokens: 1000, maxInputTokens: 600 },
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  }))
  try {
    const view = await loaded.runtime.readSessionBudget('s1')
    assert.equal(loaded.calls[0]?.sessionId, 's1')
    assert.deepEqual(view, {
      budget: { maxTotalTokens: 1000, maxInputTokens: 600 },
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    })
    assert.deepEqual(loaded.calls.map((call) => `${call.method} ${call.path}`), ['GET /api/session'])
  } finally {
    loaded.restore()
  }
})

test('2) readSessionBudget：没有预算时两项都省略', async () => {
  const loaded = await loadRuntime(() => json(200, { sessionId: 's1' }))
  try {
    assert.deepEqual(await loaded.runtime.readSessionBudget('s1'), {})
  } finally {
    loaded.restore()
  }
})

test('3) writeSessionBudget：POST 预算对象与 null 清除', async () => {
  const loaded = await loadRuntime(() => json(200, {
    sessionId: 's1',
    budget: { maxTotalTokens: 2000 },
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
  }))
  try {
    const saved = await loaded.runtime.writeSessionBudget('s1', { maxTotalTokens: 2000 })
    assert.deepEqual(saved, {
      budget: { maxTotalTokens: 2000 },
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    })
    assert.deepEqual(loaded.calls[0], {
      path: '/api/session/budget',
      method: 'POST',
      sessionId: 's1',
      body: { budget: { maxTotalTokens: 2000 } },
    })

    await loaded.runtime.writeSessionBudget('s1', null)
    assert.deepEqual(loaded.calls[1], { path: '/api/session/budget', method: 'POST', sessionId: 's1', body: { budget: null } })
  } finally {
    loaded.restore()
  }
})

test('4) writeSessionBudget：400 错误按服务端消息抛出', async () => {
  const loaded = await loadRuntime(() => json(400, { error: 'budget.maxTotalTokens must be a positive integer' }))
  try {
    await assert.rejects(
      () => loaded.runtime.writeSessionBudget('s1', { maxTotalTokens: 0 }),
      /budget\.maxTotalTokens must be a positive integer/,
    )
  } finally {
    loaded.restore()
  }
})

test('5) 预算与用量拒绝空目标和其他会话的回执', async () => {
  const loaded = await loadRuntime(() => json(200, {
    sessionId: 'other', schemaVersion: 1, calls: 0, inputTokens: 0, outputTokens: 0, unknownCalls: 0, models: [],
  }))
  try {
    await assert.rejects(loaded.runtime.readSessionBudget(''))
    await assert.rejects(loaded.runtime.writeSessionBudget('', null))
    await assert.rejects(loaded.runtime.readUsage(''))
    assert.equal(loaded.calls.length, 0)
    await assert.rejects(loaded.runtime.readSessionBudget('s1'))
    await assert.rejects(loaded.runtime.writeSessionBudget('s1', null))
    await assert.rejects(loaded.runtime.readUsage('s1'))
    assert.deepEqual(loaded.calls.map((call) => call.sessionId), ['s1', 's1', 's1'])
  } finally {
    loaded.restore()
  }
})
