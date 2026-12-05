/**
 * 会话预算的 HTTP 契约：
 *
 * - `POST /api/session` 创建时可带 budget，并写回会话头；
 * - `GET /api/session` / `GET /api/status` 暴露 budget 与累计 usage；
 * - `POST /api/session/budget` 更新/清除预算，非法预算 400；
 * - 超限的聊天以 SSE error 失败，且不再调用 provider。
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

/** 一个带调用计数的脚本 provider：每次回一段文本与 4/2 token。 */
function scripted(): { readonly factory: ProviderFactory; readonly calls: () => number } {
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream() {
      calls += 1
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 4, outputTokens: 2 } }
    },
  })
  return { factory, calls: () => calls }
}

/** 一个可切换会话的测试宿主。 */
interface Host {
  /** API 根地址。 */
  readonly url: string
  /** 当前 harness。 */
  readonly current: () => Harness
  /** provider 被调用次数。 */
  readonly calls: () => number
  /** 关闭 server 并释放全部 harness。 */
  readonly close: () => Promise<void>
}

/**
 * 起一个 host；switchSession 在同一 home 下创建/恢复会话并切换当前 harness。
 * @returns 测试宿主。
 */
async function boot(): Promise<Host> {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-budget-api-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-budget-api-home-'))
  const provider = scripted()
  const harnesses: Harness[] = []
  const create = async (sessionId?: string): Promise<Harness> => {
    const harness = await createHarness({
      cwd,
      home,
      llmFactory: provider.factory,
      ...(sessionId === undefined ? {} : { sessionId }),
    })
    harnesses.push(harness)
    return harness
  }
  let active = await create()
  const api = createHarnessApi({
    harness: () => active,
    switchSession: async (target) => {
      active = await create(target.sessionId)
      return { sessionId: active.sessionId }
    },
    status: () => ({
      schemaVersion: 1,
      sessionId: active.sessionId,
      home,
      cwd,
      model: active.modelSelection.model,
      provider: active.modelSelection.provider,
      accepting: true,
      closing: false,
      storageHealthy: true,
      plan: active.planning,
    }),
  })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    current: () => active,
    calls: provider.calls,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      for (const harness of harnesses) await harness.dispose()
    },
  }
}

/**
 * 发一个 JSON POST。
 * @param url - 完整 URL。
 * @param body - 请求体。
 * @returns 状态码与解析后的响应。
 */
async function post(url: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, json: await response.json() as Record<string, unknown> }
}

test('1) 创建时带预算；session/status 可见；更新与清除；非法预算 400', async () => {
  const host = await boot()
  try {
    const created = await post(`${host.url}/api/session`, { budget: { maxTotalTokens: 5 } })
    assert.equal(created.status, 200)
    assert.deepEqual(created.json.budget, { maxTotalTokens: 5 })
    assert.deepEqual(created.json.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })

    const session = await (await fetch(`${host.url}/api/session`)).json() as Record<string, unknown>
    assert.deepEqual(session.budget, { maxTotalTokens: 5 })
    assert.deepEqual(session.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })

    const status = await (await fetch(`${host.url}/api/status`)).json() as Record<string, unknown>
    assert.deepEqual(status.budget, { maxTotalTokens: 5 })
    assert.deepEqual(status.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })

    const updated = await post(`${host.url}/api/session/budget`, {
      budget: { maxTotalTokens: 100, maxInputTokens: 60 },
    })
    assert.equal(updated.status, 200)
    assert.deepEqual(updated.json.budget, { maxTotalTokens: 100, maxInputTokens: 60 })

    const invalid = await post(`${host.url}/api/session/budget`, { budget: { maxInputTokens: 10 } })
    assert.equal(invalid.status, 400)
    assert.match(String(invalid.json.error), /budget.maxTotalTokens is required/)
    // 坏预算不改变当前预算。
    assert.deepEqual(host.current().budget, { maxTotalTokens: 100, maxInputTokens: 60 })

    const cleared = await post(`${host.url}/api/session/budget`, { budget: null })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.budget, undefined)
    const clearedSession = await (await fetch(`${host.url}/api/session`)).json() as Record<string, unknown>
    assert.equal(clearedSession.budget, undefined)
    assert.equal(clearedSession.usage, undefined)
  } finally {
    await host.close()
  }
})

test('2) 超限聊天以 SSE error 失败且不再调用 provider；放宽预算后可继续', async () => {
  const host = await boot()
  try {
    const created = await post(`${host.url}/api/session`, { budget: { maxTotalTokens: 5 } })
    assert.equal(created.status, 200)

    const first = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'over budget' }),
    })
    const firstBody = await first.text()
    assert.match(firstBody, /event: error/)
    assert.match(firstBody, /budget exceeded: total 6\/5/)
    // 只发生了一次模型调用；第二步/下一轮没有再请求。
    assert.equal(host.calls(), 1)
    const session = await (await fetch(`${host.url}/api/session`)).json() as Record<string, unknown>
    assert.deepEqual(session.usage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 })

    const second = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'still over' }),
    })
    const secondBody = await second.text()
    assert.match(secondBody, /budget exceeded: total 6\/5/)
    assert.equal(host.calls(), 1)

    // 放宽预算后同一会话恢复正常对话。
    const raised = await post(`${host.url}/api/session/budget`, { budget: { maxTotalTokens: 100 } })
    assert.equal(raised.status, 200)
    const third = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'now allowed' }),
    })
    const thirdBody = await third.text()
    assert.match(thirdBody, /event: delta/)
    assert.match(thirdBody, /ok/)
    assert.doesNotMatch(thirdBody, /budget exceeded/)
    const finalSession = await (await fetch(`${host.url}/api/session`)).json() as Record<string, unknown>
    assert.deepEqual(finalSession.usage, { inputTokens: 8, outputTokens: 4, totalTokens: 12 })
  } finally {
    await host.close()
  }
})
