/**
 * 灵感集的 API 契约：`GET /api/notes` 读取、`POST /api/notes` 追加一条。
 *
 * 这里只验证 wire 形状与错误语义；落盘由宿主负责，本测试用回调代替，
 * 断言的是「读原样返回、写校验正文、失败回 400 不伪装成功」。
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
import type { NotesPayload, HarnessApiOptions } from '../src/index.ts'

/** 固定回复的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'API OK' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/**
 * 启动 harness 与 API server。
 * @param extra - 额外 API 选项。
 * @returns 地址与关闭函数。
 */
async function boot(extra: Partial<HarnessApiOptions> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-notes-api-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-notes-api-home-'))
  const harness: Harness = await createHarness({ cwd, home, llmFactory: factory })
  const api = createHarnessApi({ harness, ...extra })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.dispose()
    },
  }
}

/** 一个非空载荷。 */
const payload: NotesPayload = {
  schemaVersion: 1,
  notes: [{ text: '第一条想法', at: '2026-12-13T08:00:00.000Z' }],
}

test('GET/POST /api/notes 在没有入口时都是 404', async () => {
  const host = await boot()
  try {
    assert.equal((await fetch(`${host.url}/api/notes`)).status, 404)
    assert.equal((await fetch(`${host.url}/api/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x' }),
    })).status, 404)
  } finally {
    await host.close()
  }
})

test('GET /api/notes 原样返回宿主给的清单', async () => {
  const host = await boot({ readNotes: () => payload })
  try {
    const response = await fetch(`${host.url}/api/notes`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), payload)
  } finally {
    await host.close()
  }
})

test('POST /api/notes 把正文交给宿主并返回写入后的载荷', async () => {
  const seen: string[] = []
  const host = await boot({
    addNote: (text) => {
      seen.push(text)
      return { schemaVersion: 1, notes: [{ text, at: '2026-12-13T09:00:00.000Z' }] }
    },
  })
  try {
    const response = await fetch(`${host.url}/api/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '  记住这个想法  ' }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(seen, ['  记住这个想法  '])
    const body = await response.json() as NotesPayload
    assert.equal(body.notes[0]?.text, '  记住这个想法  ')
  } finally {
    await host.close()
  }
})

test('POST /api/notes 拒绝空正文与非字符串，且不带调用宿主', async () => {
  let called = false
  const host = await boot({
    addNote: () => {
      called = true
      return payload
    },
  })
  try {
    for (const text of ['', '   ', 123, undefined]) {
      const response = await fetch(`${host.url}/api/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      })
      assert.equal(response.status, 400)
    }
    assert.equal(called, false)
  } finally {
    await host.close()
  }
})

test('POST /api/notes 落盘失败回 400 与原因，不伪装成功', async () => {
  const host = await boot({
    addNote: () => {
      throw new Error('ideas.md 写不了')
    },
  })
  try {
    const response = await fetch(`${host.url}/api/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '想法' }),
    })
    assert.equal(response.status, 400)
    assert.match(JSON.stringify(await response.json()), /ideas\.md 写不了/)
  } finally {
    await host.close()
  }
})

test('GET /api/notes 读取失败回 500 与原因', async () => {
  const host = await boot({
    readNotes: () => {
      throw new Error('ideas.md 读不了')
    },
  })
  try {
    const response = await fetch(`${host.url}/api/notes`)
    assert.equal(response.status, 500)
    assert.match(JSON.stringify(await response.json()), /ideas\.md 读不了/)
  } finally {
    await host.close()
  }
})
