/**
 * Web host 的契约测试：首页、SSE 对话、done 事件与关闭。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatRequest, ProviderFactory } from '@new-harness/llm'
import { startWebHost } from '../src/server.ts'

/** 固定回一段文本的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'hello web' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

test('1) 首页与 SSE 对话', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const page = await fetch(host.url)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /new-harness/)
    assert.match(html, /id="sessions"/)
    assert.match(html, /id="editMode"/)
    assert.match(html, /id="plugins"/)
    assert.match(html, /id="subagents"/)
    assert.match(html, /id="childModeEditor"/)
    assert.match(html, /src="\/client.js"/)
    const script = await fetch(`${host.url}/client.js`)
    assert.equal(script.status, 200)
    assert.match(await script.text(), /refreshSessions/)
    const style = await fetch(`${host.url}/client.css`)
    assert.equal(style.status, 200)
    assert.match(style.headers.get('content-type') ?? '', /text\/css/)

    const response = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
    const body = await response.text()
    assert.match(body, /event: delta/)
    assert.match(body, /hello web/)
    assert.match(body, /event: done/)
    assert.match(body, new RegExp(host.sessionId))
  } finally {
    await host.close()
  }
})

test('2) 空消息返回 400', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const response = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '   ' }),
    })
    assert.equal(response.status, 400)
  } finally {
    await host.close()
  }
})

test('3) 上传附件保存到 attachments/', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const response = await fetch(`${host.url}/api/attach?name=note.txt`, {
      method: 'POST',
      body: 'hello',
    })
    assert.equal(response.status, 200)
    const saved = await response.json() as { path: string; bytes: number }
    assert.equal(saved.path, 'attachments/note.txt')
    assert.equal(saved.bytes, 5)
    assert.equal(await readFile(join(cwd, saved.path), 'utf8'), 'hello')
  } finally {
    await host.close()
  }
})
test('4) token 保护页面与 API', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory, token: 'secret' })
  try {
    assert.equal((await fetch(host.url)).status, 401)
    assert.equal((await fetch(`${host.url}/?token=secret`)).status, 200)
    const denied = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    assert.equal(denied.status, 401)
    const allowed = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: JSON.stringify({ message: 'hi' }),
    })
    assert.equal(allowed.status, 200)
    assert.match(await allowed.text(), /event: done/)
  } finally {
    await host.close()
  }
})
test('5) 列出会话并切换当前会话', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const listed = await (await fetch(`${host.url}/api/sessions`)).json() as { sessions: Array<{ id: string }> }
    assert.ok(listed.sessions.some((session) => session.id === host.sessionId))
    const switched = await fetch(`${host.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'switched' }),
    })
    assert.equal(switched.status, 200)
    assert.deepEqual(await switched.json(), { sessionId: 'switched' })
    const current = await (await fetch(`${host.url}/api/session`)).json() as { sessionId: string }
    assert.equal(current.sessionId, 'switched')
  } finally {
    await host.close()
  }
})
test('6) 按模式新建会话', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'pong.md'), 'Always answer PONG.\n', 'utf8')
  const requests: ChatRequest[] = []
  const capture: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: capture })
  try {
    const modes = await (await fetch(`${host.url}/api/modes`)).json() as { modes: Array<{ name: string }> }
    assert.ok(modes.modes.some((mode) => mode.name === 'pong'))
    const switched = await fetch(`${host.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'pong' }),
    })
    assert.equal(switched.status, 200)
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    assert.equal(chat.status, 200)
    await chat.text()
    assert.equal(requests[0]?.messages[0]?.role, 'system')
    assert.match(requests[0]?.messages[0]?.content ?? '', /PONG/)
  } finally {
    await host.close()
  }
})
test('7) 列出插件加载错误', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  await mkdir(join(home, 'plugins'), { recursive: true })
  await writeFile(join(home, 'plugins', 'bad.mjs'), 'export function apply() { throw new Error("boom") }\n', 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const data = await (await fetch(`${host.url}/api/plugins`)).json() as {
      plugins: Array<{ name: string; error?: string }>
    }
    assert.match(data.plugins.find((plugin) => plugin.name === 'bad')?.error ?? '', /boom/)
  } finally {
    await host.close()
  }
})
test('8) x-session-id 路由到对应会话', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    for (const sessionId of ['a', 'b']) {
      const switched = await fetch(`${host.url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      })
      assert.equal(switched.status, 200)
    }
    for (const [sessionId, message] of [['a', 'one'], ['b', 'two']]) {
      const response = await fetch(`${host.url}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session-id': sessionId! },
        body: JSON.stringify({ message }),
      })
      assert.equal(response.status, 200)
      await response.text()
    }
    const turnsA = await (await fetch(`${host.url}/api/turns`, { headers: { 'x-session-id': 'a' } })).json() as {
      turns: Array<{ input: string }>
    }
    const turnsB = await (await fetch(`${host.url}/api/turns`, { headers: { 'x-session-id': 'b' } })).json() as {
      turns: Array<{ input: string }>
    }
    assert.equal(turnsA.turns.at(-1)?.input, 'one')
    assert.equal(turnsB.turns.at(-1)?.input, 'two')
  } finally {
    await host.close()
  }
})
test('9) 插件重载与状态', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  await mkdir(join(home, 'plugins'), { recursive: true })
  await writeFile(join(home, 'plugins', 'life.mjs'), 'export function apply() { return () => {} }\n', 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const reloaded = await fetch(`${host.url}/api/plugins/reload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'life' }),
    })
    assert.equal(reloaded.status, 200)
    const body = await reloaded.json() as { plugin: { status?: string } }
    assert.equal(body.plugin.status, 'loaded')
    const disabled = await fetch(`${host.url}/api/plugins/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'life' }),
    })
    assert.equal(disabled.status, 200)
    const enabled = await fetch(`${host.url}/api/plugins/enable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'life' }),
    })
    assert.equal(enabled.status, 200)
    const listed = await (await fetch(`${host.url}/api/plugins`)).json() as {
      plugins: Array<{ name: string; status?: string }>
    }
    assert.equal(listed.plugins.find((plugin) => plugin.name === 'life')?.status, 'loaded')
  } finally {
    await host.close()
  }
})
test('10) 模式编辑 API 与新建会话', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const requests: ChatRequest[] = []
  const capture: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: capture })
  try {
    const saved = await fetch(`${host.url}/api/modes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'editor', content: 'You are EDITOR.\n' }),
    })
    assert.equal(saved.status, 200)
    const read = await (await fetch(`${host.url}/api/modes/editor`)).json() as { content: string }
    assert.match(read.content, /EDITOR/)
    const switched = await fetch(`${host.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'editor' }),
    })
    assert.equal(switched.status, 200)
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    assert.equal(chat.status, 200)
    await chat.text()
    assert.match(requests[0]?.messages[0]?.content ?? '', /EDITOR/)
    const deleted = await fetch(`${host.url}/api/modes/editor`, { method: 'DELETE' })
    assert.equal(deleted.status, 200)
    const listed = await (await fetch(`${host.url}/api/modes`)).json() as { modes: Array<{ name: string }> }
    assert.equal(listed.modes.some((mode) => mode.name === 'editor'), false)
  } finally {
    await host.close()
  }
})