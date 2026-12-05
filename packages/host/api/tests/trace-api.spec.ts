/**
 * 执行轨迹 API 的契约测试：默认当前会话、显式 sessionId、未知 404、
 * 空 sessionId 400 与构建失败 500。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { createHarness } from '@new-harness/base'
import { createHarnessApi } from '../src/index.ts'

/** 最小轨迹载荷。 */
const TRACE = {
  schemaVersion: 1,
  sessionId: 's1',
  trace: [{
    id: 'turn-1',
    name: 'Turn 1',
    kind: 'turn',
    startSeq: 0,
    startAt: 0,
    endAt: 10,
    durationMs: 10,
    status: 'ok',
    attributes: {},
    turn: 1,
    steps: [],
    toolCount: 0,
    modelCalls: 0,
  }],
}

/**
 * 建一个最小 harness 与 API server。
 * @param trace - 轨迹回调。
 * @returns 地址与关闭函数。
 */
async function boot(trace: (sessionId: string) => Promise<unknown | undefined>) {
  const harness = await createHarness()
  const api = createHarnessApi({ harness, trace })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    sessionId: harness.sessionId,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.dispose()
    },
  }
}

test('1) 省略 sessionId 用当前会话；显式 sessionId 透传', async () => {
  const calls: string[] = []
  const host = await boot(async (sessionId) => {
    calls.push(sessionId)
    return { ...TRACE, sessionId }
  })
  try {
    const current = await fetch(`${host.url}/api/trace`)
    assert.equal(current.status, 200)
    assert.equal((await current.json() as { sessionId: string }).sessionId, host.sessionId)
    const explicit = await fetch(`${host.url}/api/trace?sessionId=other`)
    assert.equal(explicit.status, 200)
    assert.equal((await explicit.json() as { sessionId: string }).sessionId, 'other')
    assert.deepEqual(calls, [host.sessionId, 'other'])
  } finally {
    await host.close()
  }
})

test('2) 未知会话 404、空 sessionId 400、构建失败 500 且错误可见', async () => {
  const host = await boot(async (sessionId) => {
    if (sessionId === 'missing') return undefined
    if (sessionId === 'broken') throw new Error('record is corrupt')
    return TRACE
  })
  try {
    const missing = await fetch(`${host.url}/api/trace?sessionId=missing`)
    assert.equal(missing.status, 404)
    assert.match((await missing.json() as { error: string }).error, /not found/)
    const empty = await fetch(`${host.url}/api/trace?sessionId=`)
    assert.equal(empty.status, 400)
    const broken = await fetch(`${host.url}/api/trace?sessionId=broken`)
    assert.equal(broken.status, 500)
    assert.match((await broken.json() as { error: string }).error, /corrupt/)
  } finally {
    await host.close()
  }
})
