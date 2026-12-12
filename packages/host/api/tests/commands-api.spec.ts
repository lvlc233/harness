/**
 * 斜杠命令的 API 契约：`GET /api/commands`，以及 `POST /api/chat`、
 * `POST /api/session/queue`、`POST /api/session/steer` 三个入口的展开行为。
 *
 * 这里只验证 wire 形状与分发：命令文件的读写由 `@new-harness/command` 负责，
 * 本测试用一对回调代替，断言的是「展开只做一次、失败不退回原文」。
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
import type { CommandsPayload, HarnessApiOptions } from '../src/index.ts'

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
 * @returns 地址、harness 与关闭函数。
 */
async function boot(extra: Partial<HarnessApiOptions> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-commands-api-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-commands-api-home-'))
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

/** 读最近一轮的输入正文。 */
async function lastInput(url: string): Promise<string> {
  const history = await (await fetch(`${url}/api/history`)).json() as {
    turns: Array<{ input: string }>
  }
  const last = history.turns[history.turns.length - 1]
  assert.ok(last !== undefined)
  return last.input
}

const payload: CommandsPayload = {
  schemaVersion: 1,
  commands: [{ name: 'review', description: '审一遍改动' }],
}

test('GET /api/commands 在没有命令入口时是 404', async () => {
  const host = await boot()
  try {
    const response = await fetch(`${host.url}/api/commands`)
    assert.equal(response.status, 404)
  } finally {
    await host.close()
  }
})

test('GET /api/commands 原样返回宿主给的清单', async () => {
  const host = await boot({ commands: () => payload })
  try {
    const response = await fetch(`${host.url}/api/commands`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), payload)
  } finally {
    await host.close()
  }
})

test('POST /api/chat 只展开一次，进会话的是展开后的正文', async () => {
  const seen: string[] = []
  const host = await boot({
    expandSlashCommand: (text) => {
      seen.push(text)
      return `展开后：${text}`
    },
  })
  try {
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '/review 看看 auth' }),
    })
    const frames = await chat.text()
    assert.deepEqual(seen, ['/review 看看 auth'])
    assert.equal(await lastInput(host.url), '展开后：/review 看看 auth')
    // 首帧把这一轮的正文交给页面：气泡显示的是它，不是 composer 里的原文，否则
    // 刷新（从 turn.input 重建）前后同一条消息会是两个不同的字符串。
    assert.match(frames, /event: input\ndata: \{"text":"展开后：\/review 看看 auth"\}\n\n/)
  } finally {
    await host.close()
  }
})

test('带 blocks 的消息不展开：命令只认纯文本', async () => {
  const seen: string[] = []
  const host = await boot({
    expandSlashCommand: (text) => {
      seen.push(text)
      return `展开后：${text}`
    },
  })
  try {
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ blocks: [{ type: 'text', text: '/review' }] }),
    })
    await chat.text()
    assert.deepEqual(seen, [])
    assert.equal(await lastInput(host.url), '/review')
  } finally {
    await host.close()
  }
})

test('展开失败回 400 与原因，不退回原文发出去', async () => {
  const host = await boot({
    expandSlashCommand: () => {
      throw new Error('commands 目录读不了')
    },
  })
  try {
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '/review' }),
    })
    assert.equal(chat.status, 400)
    assert.match(JSON.stringify(await chat.json()), /commands 目录读不了/)
    const history = await (await fetch(`${host.url}/api/history`)).json() as { turns: unknown[] }
    assert.equal(history.turns.length, 0)
  } finally {
    await host.close()
  }
})

test('排队与注入走同一个展开闸口', async () => {
  const seen: string[] = []
  const host = await boot({
    expandSlashCommand: (text) => {
      seen.push(text)
      return `展开后：${text}`
    },
  })
  try {
    const queued = await fetch(`${host.url}/api/session/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '/review' }),
    })
    assert.equal(queued.status, 200)
    // 入队立刻返回投影；空闲会话会马上开始执行这一条，所以只看返回值。
    const body = await queued.json() as { queued: { content: string } }
    assert.equal(body.queued.content, '展开后：/review')
    assert.deepEqual(seen, ['/review'])
  } finally {
    await host.close()
  }
})
