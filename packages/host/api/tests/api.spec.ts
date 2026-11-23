/**
 * host API 的契约测试：会话/轮次查询、chat SSE、附件与鉴权。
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
import { createApprovalBroker, createHarnessApi } from '../src/index.ts'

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
 * @returns 地址、harness 与关闭函数。
 */
async function boot(authorize?: (request: import('node:http').IncomingMessage) => boolean) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-api-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-api-home-'))
  const harness: Harness = await createHarness({ cwd, home, llmFactory: factory })
  const api = createHarnessApi({ harness, cwd, ...(authorize === undefined ? {} : { authorize }) })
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

test('2) 附件上传与鉴权', async () => {
  const host = await boot((request) => request.headers.authorization === 'Bearer secret')
  try {
    assert.equal((await fetch(`${host.url}/api/session`)).status, 401)
    const upload = await fetch(`${host.url}/api/attach?name=a.txt`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret' },
      body: 'hello',
    })
    assert.equal(upload.status, 200)
    assert.deepEqual(await upload.json(), { path: 'attachments/a.txt', bytes: 5 })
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
  assert.equal(broker.resolve(prompts[0]!.id, true), true)
  assert.equal(await pending, true)
  assert.equal(broker.resolve('missing', true), false)
  const pending2 = broker.ask({ kind: 'command', command: 'echo y', cwd: '.' })
  broker.denyAll()
  assert.equal(await pending2, false)
  off()
})