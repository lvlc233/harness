/**
 * Web host 的契约测试：新前端产物/内联回落、状态端点、tree/file 边界、SSE 对话与关闭。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { ChatRequest, ProviderFactory } from '@new-harness/llm'
import { startWebHost } from '../src/server.ts'

/** 固定回一段文本的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'hello web' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/** 新前端产物是否已构建；`dist/` 不进 git，缺失时服务端回落到内联页面。 */
const distBuilt = existsSync(new URL('../../client/dist/index.html', import.meta.url))

test('1) 首页与 SSE 对话', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const page = await fetch(host.url)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type') ?? '', /text\/html/)
    const html = await page.text()
    // 构建产物存在时是 Vite 入口，缺失时是内联页面。
    assert.ok(html.includes('id="root"') || html.includes('id="sessions"'), html)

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
test('11) 新前端产物：入口、静态资源与 SPA 回落', { skip: !distBuilt }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const page = await fetch(host.url)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /id="root"/)
    const script = /<script[^>]+src="([^"]+)"/.exec(html)?.[1]
    assert.ok(script !== undefined)
    const code = await fetch(`${host.url}${script}`)
    assert.equal(code.status, 200)
    assert.match(code.headers.get('content-type') ?? '', /text\/javascript/)
    const style = /<link[^>]+href="([^"]+\.css)"/.exec(html)?.[1]
    assert.ok(style !== undefined)
    const css = await fetch(`${host.url}${style}`)
    assert.equal(css.status, 200)
    assert.match(css.headers.get('content-type') ?? '', /text\/css/)
    const icon = await fetch(`${host.url}/favicon.svg`)
    assert.equal(icon.status, 200)
    assert.match(icon.headers.get('content-type') ?? '', /image\/svg\+xml/)
    const spa = await fetch(`${host.url}/workspace/files`)
    assert.equal(spa.status, 200)
    assert.match(await spa.text(), /id="root"/)
  } finally {
    await host.close()
  }
})
test('12) 内联页面回落', { skip: distBuilt }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const page = await fetch(host.url)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /id="sessions"/)
    assert.match(html, /src="\/client.js"/)
    const script = await fetch(`${host.url}/client.js`)
    assert.equal(script.status, 200)
    assert.match(await script.text(), /refreshSessions/)
    const style = await fetch(`${host.url}/client.css`)
    assert.equal(style.status, 200)
    assert.match(style.headers.get('content-type') ?? '', /text\/css/)
  } finally {
    await host.close()
  }
})
test('13) 状态、模型与历史端点', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const status = await (await fetch(`${host.url}/api/status`)).json() as {
      schemaVersion: number
      sessionId: string
      home: string
      cwd: string
      model: string
      provider: string
      accepting: boolean
      closing: boolean
      storageHealthy: boolean
    }
    assert.deepEqual(status, {
      schemaVersion: 1,
      sessionId: host.sessionId,
      home,
      cwd,
      model: 'deepseek-chat',
      provider: 'deepseek',
      accepting: true,
      closing: false,
      storageHealthy: true,
    })

    const models = await (await fetch(`${host.url}/api/models`)).json() as {
      schemaVersion: number
      default: { model: string; provider: string }
      primaryRoutes: Array<{ name: string; model: string; provider: string }>
    }
    assert.equal(models.schemaVersion, 1)
    assert.deepEqual(models.default, { model: 'deepseek-chat', provider: 'deepseek' })
    assert.deepEqual(models.primaryRoutes[0], { name: 'primary', model: 'deepseek-chat', provider: 'deepseek' })

    const before = await (await fetch(`${host.url}/api/history`)).json() as { turns: unknown[] }
    assert.deepEqual(before.turns, [])

    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    assert.equal(chat.status, 200)
    await chat.text()

    const after = await (await fetch(`${host.url}/api/history`)).json() as {
      turns: Array<{ input: string; reply: string; outcome: string }>
    }
    assert.equal(after.turns.length, 1)
    assert.equal(after.turns[0]?.input, 'hi')
    assert.equal(after.turns[0]?.reply, 'hello web')
    assert.equal(after.turns[0]?.outcome, 'completed')
  } finally {
    await host.close()
  }
})
test('14) tree/file 相对 cwd 并拒绝逃逸', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  await writeFile(join(cwd, 'notes.txt'), 'hello tree', 'utf8')
  await mkdir(join(cwd, 'docs'))
  await writeFile(join(cwd, 'docs', 'inner.txt'), 'inner', 'utf8')
  const outside = `${basename(cwd)}-outside.txt`
  await writeFile(join(cwd, '..', outside), 'outside', 'utf8')
  await writeFile(join(cwd, 'big.txt'), 'a'.repeat(1024 * 1024 + 1), 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const root = await (await fetch(`${host.url}/api/tree`)).json() as {
      entries: Array<{ name: string; path: string; directory: boolean; link: boolean }>
      truncated: boolean
    }
    assert.equal(root.truncated, false)
    assert.deepEqual(root.entries.find((entry) => entry.name === 'notes.txt'), {
      name: 'notes.txt',
      path: 'notes.txt',
      directory: false,
      link: false,
    })
    assert.deepEqual(root.entries.find((entry) => entry.name === 'docs'), {
      name: 'docs',
      path: 'docs',
      directory: true,
      link: false,
    })

    const nested = await (await fetch(`${host.url}/api/tree?path=docs`)).json() as {
      entries: Array<{ name: string; path: string; directory: boolean }>
    }
    assert.deepEqual(nested.entries, [{ name: 'inner.txt', path: 'docs/inner.txt', directory: false, link: false }])

    const file = await (await fetch(`${host.url}/api/file?path=notes.txt`)).json() as { text: string }
    assert.deepEqual(file, { text: 'hello tree' })

    const escapeTree = await fetch(`${host.url}/api/tree?path=..`)
    assert.equal(escapeTree.status, 400)
    assert.match(((await escapeTree.json()) as { error: string }).error, /escapes cwd/)

    const escapeFile = await fetch(`${host.url}/api/file?path=${encodeURIComponent(`../${outside}`)}`)
    assert.equal(escapeFile.status, 400)
    assert.match(((await escapeFile.json()) as { error: string }).error, /escapes cwd/)

    const directory = await fetch(`${host.url}/api/file?path=docs`)
    assert.equal(directory.status, 400)
    assert.match(((await directory.json()) as { error: string }).error, /not a regular file/)

    const tooLarge = await fetch(`${host.url}/api/file?path=big.txt`)
    assert.equal(tooLarge.status, 400)
    assert.match(((await tooLarge.json()) as { error: string }).error, /too large/)
  } finally {
    await host.close()
  }
})

test('15) UI 插件发现与静态服务', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const plugins = join(home, 'ui-plugins')
  await mkdir(join(plugins, 'nested'), { recursive: true })
  await writeFile(join(plugins, 'nested', 'inner.js'), 'export const inner = 0\n', 'utf8')
  await writeFile(join(plugins, 'zulu.mjs'), 'export const zulu = 2\n', 'utf8')
  await writeFile(join(plugins, 'hello.js'), 'export const hello = 1\n', 'utf8')
  await writeFile(join(plugins, 'note.txt'), 'not a module\n', 'utf8')
  // home 根部的同名文件用来验证逃逸请求读不到插件目录之外。
  await writeFile(join(home, 'secret.js'), 'secret\n', 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory })
  try {
    const index = await fetch(`${host.url}/ui-plugins/index.json`)
    assert.equal(index.status, 200)
    assert.match(index.headers.get('content-type') ?? '', /application\/json/)
    assert.deepEqual(await index.json(), {
      plugins: [
        { name: 'hello.js', url: '/ui-plugins/hello.js' },
        { name: 'zulu.mjs', url: '/ui-plugins/zulu.mjs' },
      ],
    })

    const module = await fetch(`${host.url}/ui-plugins/hello.js`)
    assert.equal(module.status, 200)
    assert.equal(module.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.equal(await module.text(), 'export const hello = 1\n')

    const mjs = await fetch(`${host.url}/ui-plugins/zulu.mjs`)
    assert.equal(mjs.status, 200)
    assert.equal(mjs.headers.get('content-type'), 'text/javascript; charset=utf-8')

    for (const pathname of [
      '/ui-plugins/note.txt',
      '/ui-plugins/nested/inner.js',
      '/ui-plugins/nested',
      '/ui-plugins/',
      '/ui-plugins/missing.js',
      '/ui-plugins/%2e%2e%2fsecret.js',
      '/ui-plugins/..%2fsecret.js',
      '/ui-plugins/%2e%2e%2f%2e%2e%2fsecret.js',
      '/ui-plugins/%2Fsecret.js',
    ]) {
      const response = await fetch(`${host.url}${pathname}`)
      assert.equal(response.status, 404, pathname)
    }
  } finally {
    await host.close()
  }
})

test('16) 没有 ui-plugins 目录时发现为空且不要求 token', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: factory, token: 'secret' })
  try {
    assert.equal((await fetch(host.url)).status, 401)
    const index = await fetch(`${host.url}/ui-plugins/index.json`)
    assert.equal(index.status, 200)
    assert.deepEqual(await index.json(), { plugins: [] })
  } finally {
    await host.close()
  }
})
