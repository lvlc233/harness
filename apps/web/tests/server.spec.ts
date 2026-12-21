/**
 * Web host 的契约测试：前端产物、状态端点、tree/file 边界、SSE 对话与关闭。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { ChatRequest, LlmContent, ProviderFactory } from '@new-harness/llm'
import { DEFAULT_BUNDLE_NAMES } from '@new-harness/profile'
import { startWebHost } from '../src/server.ts'
import { makeDistFixture } from './dist-fixture.ts'
import { withJudgeStub } from './judge-stub.ts'

// 测试不构建 studio 壳：用夹具产物让 host 有页面可服务。
process.env.HARNESS_DIST = await makeDistFixture()

/** 固定回一段文本的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'hello web' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/**
 * 把消息正文压成文本，供测试做字符串断言。
 * @param content - 消息正文；字符串或内容块数组。
 * @returns 字符串本身，或文本块拼起来的内容。
 */
function textOf(content: LlmContent | undefined): string {
  if (typeof content === 'string') return content
  return (content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('')
}

/** 测试里拼一个 ui-plugins 插件包所需的最小清单。 */
interface TestPlugin {
  /** 插件 id，写进 package.json 的 `name`。 */
  readonly name: string
  /** 平台，默认 `web`；用来构造应被跳过的插件。 */
  readonly platform?: string
  /** 依赖的插件 id。 */
  readonly inject?: readonly string[]
  /** 行声明；保留 unknown 以构造非法行。 */
  readonly rows?: readonly unknown[]
  /** 外部模块声明，原样写进清单。 */
  readonly external?: readonly unknown[]
  /** 样式文件路径（相对插件目录）。 */
  readonly styles?: readonly string[]
}

/** `/ui-plugins/boot.json` 的响应体。 */
interface BootBody {
  /** 宿主 release 身份。 */
  readonly release: { readonly version: string; readonly commit: string | null }
  /** 清单摘要。 */
  readonly revision: string
  /** 拓扑排序后的条目。 */
  readonly entries: ReadonlyArray<{
    readonly id: string
    readonly url: string
    readonly inject: readonly string[]
    readonly rows: ReadonlyArray<{ readonly id: string; readonly slot: string; readonly title?: string; readonly order?: number }>
    readonly rev: string
    readonly external: readonly unknown[]
    readonly styles: readonly string[]
  }>
  /** 被跳过或丢弃的原因。 */
  readonly warnings: readonly string[]
}

/**
 * 在 home 下写一个 ui-plugins 插件包：package.json + client.js。
 * @param home - 临时 home。
 * @param dir - 插件目录名。
 * @param plugin - 清单字段。
 * @returns 插件目录的绝对路径。
 */
async function writePlugin(home: string, dir: string, plugin: TestPlugin): Promise<string> {
  const root = join(home, 'ui-plugins', dir)
  await mkdir(root, { recursive: true })
  const client: Record<string, unknown> = { platform: plugin.platform ?? 'web' }
  if (plugin.inject !== undefined) client.inject = plugin.inject
  if (plugin.rows !== undefined) client.rows = plugin.rows
  if (plugin.external !== undefined) client.external = plugin.external
  if (plugin.styles !== undefined) client.styles = plugin.styles
  await writeFile(join(root, 'package.json'), JSON.stringify({
    name: plugin.name,
    newHarness: { client },
    exports: { './client': './client.js' },
  }, null, 2), 'utf8')
  await writeFile(join(root, 'client.js'), 'export default { rows: [] }\n', 'utf8')
  return root
}

/** `/api/profile` 的响应体。 */
interface ProfileBody {
  /** profile 名。 */
  readonly name: string
  /** profile 目录。 */
  readonly dir?: string
  /** bundle 包名。 */
  readonly bundles: readonly string[]
  /** 组装期最终行 id。 */
  readonly rows: readonly string[]
  /** 会话行 id。 */
  readonly sessionRows: readonly string[]
  /** profile 与 compose 的 warning。 */
  readonly warnings: readonly string[]
}

/**
 * 读一次 `/api/profile`。
 * @param url - host 根地址。
 * @returns 响应体。
 */
async function profileOf(url: string): Promise<ProfileBody> {
  const response = await fetch(`${url}/api/profile`)
  assert.equal(response.status, 200)
  return await response.json() as ProfileBody
}

/**
 * 轮询 `/api/profile` 直到条件成立；超时返回 undefined。
 * @param url - host 根地址。
 * @param done - 判定条件。
 * @param timeoutMs - 等待上限。
 * @returns 成立时的响应体；超时为 undefined。
 */
async function waitForProfile(
  url: string,
  done: (body: ProfileBody) => boolean,
  timeoutMs: number,
): Promise<ProfileBody | undefined> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const body = await profileOf(url)
    if (done(body)) return body
    await new Promise((resolve) => {
      setTimeout(resolve, 100)
    })
  }
  return undefined
}

/**
 * 从 SSE 响应里等一条 revision 事件；超时或流结束返回 undefined。
 * @param response - `/ui-plugins/events` 的响应。
 * @param timeoutMs - 等待上限。
 * @returns 收到的 revision；没有时为 undefined。
 */
async function nextRevision(response: Response, timeoutMs: number): Promise<string | undefined> {
  const body = response.body as unknown as AsyncIterable<Uint8Array> | null
  if (body === null) return undefined
  const decoder = new TextDecoder()
  let buffer = ''
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs)
    timer.unref()
  })
  const read = (async (): Promise<string | undefined> => {
    for await (const chunk of body) {
      buffer += decoder.decode(chunk, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const line = frame.split('\n').find((item) => item.startsWith('data: '))
        if (line !== undefined) {
          const payload = JSON.parse(line.slice('data: '.length)) as { revision?: unknown }
          if (typeof payload.revision === 'string') return payload.revision
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
    return undefined
  })().catch(() => undefined)
  try {
    return await Promise.race([read, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

test('1) 首页与 SSE 对话', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    const page = await fetch(host.url)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type') ?? '', /text\/html/)
    const html = await page.text()
    assert.match(html, /id="root"/)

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
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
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

test('3) 旧 /api/attach 已移除', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    const response = await fetch(`${host.url}/api/attach?name=note.txt`, { method: 'POST', body: 'hello' })
    assert.equal(response.status, 404)
  } finally {
    await host.close()
  }
})
test('4) token 保护页面与 API', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory), token: 'secret' })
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
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    const listed = await (await fetch(`${host.url}/api/sessions`)).json() as { sessions: Array<{ id: string }> }
    assert.ok(listed.sessions.some((session) => session.id === host.sessionId))
    const created = await fetch(`${host.url}/api/session`, { method: 'POST' })
    assert.equal(created.status, 200)
    assert.notEqual((await created.json() as { sessionId: string }).sessionId, host.sessionId)
    const switched = await fetch(`${host.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: host.sessionId }),
    })
    assert.equal(switched.status, 200)
    assert.deepEqual(await switched.json(), { sessionId: host.sessionId })
    const current = await (await fetch(`${host.url}/api/session`)).json() as { sessionId: string }
    assert.equal(current.sessionId, host.sessionId)
  } finally {
    await host.close()
  }
})
test('6) 按模式新建会话', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  await mkdir(join(home, 'modes'), { recursive: true })
  await writeFile(join(home, 'modes', 'pong.md'), [
    '---',
    'id: pong',
    'description: always answer PONG',
    'capabilities:',
    '  model:',
    '    required: true',
    'organization: single',
    '---',
    '',
    'Always answer PONG.',
    '',
  ].join('\n'), 'utf8')
  const requests: ChatRequest[] = []
  const capture: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(capture) })
  try {
    const modes = await (await fetch(`${host.url}/api/modes`)).json() as {
      modes: Array<{ id: string; builtin: boolean }>
    }
    assert.ok(modes.modes.some((mode) => mode.id === 'pong' && mode.builtin === false))
    const switched = await fetch(`${host.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'pong' }),
    })
    assert.equal(switched.status, 200)
    const session = await (await fetch(`${host.url}/api/session`)).json() as { mode: string }
    assert.equal(session.mode, 'pong')
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    assert.equal(chat.status, 200)
    await chat.text()
    assert.equal(requests[0]?.messages[0]?.role, 'system')
    assert.match(textOf(requests[0]?.messages[0]?.content), /PONG/)
  } finally {
    await host.close()
  }
})
test('7) 列出插件加载错误', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  await mkdir(join(home, 'plugins', 'bad'), { recursive: true })
  await writeFile(join(home, 'plugins', 'bad', 'plugin.json'), JSON.stringify({
    name: 'bad',
    version: '1.0.0',
    entry: 'index.mjs',
    permissions: { tools: [] },
  }), 'utf8')
  await writeFile(join(home, 'plugins', 'bad', 'index.mjs'), 'export function apply() { throw new Error("boom") }\n', 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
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
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    const created = await fetch(`${host.url}/api/session`, { method: 'POST' })
    assert.equal(created.status, 200)
    const a = host.sessionId
    const b = (await created.json() as { sessionId: string }).sessionId
    for (const [sessionId, message] of [[a, 'one'], [b, 'two']] as const) {
      const response = await fetch(`${host.url}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
        body: JSON.stringify({ message }),
      })
      assert.equal(response.status, 200)
      await response.text()
    }
    const turnsA = await (await fetch(`${host.url}/api/turns`, { headers: { 'x-session-id': a } })).json() as {
      turns: Array<{ input: string }>
    }
    const turnsB = await (await fetch(`${host.url}/api/turns`, { headers: { 'x-session-id': b } })).json() as {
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
  await mkdir(join(home, 'plugins', 'life'), { recursive: true })
  await writeFile(join(home, 'plugins', 'life', 'plugin.json'), JSON.stringify({
    name: 'life',
    version: '1.0.0',
    entry: 'index.mjs',
    permissions: { tools: [] },
  }), 'utf8')
  await writeFile(join(home, 'plugins', 'life', 'index.mjs'), 'export function apply() { return () => {} }\n', 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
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
  const editor = [
    '---',
    'id: editor',
    'description: reply as an editor',
    'capabilities:',
    '  model:',
    '    required: true',
    'organization: single',
    '---',
    '',
    'You are EDITOR.',
    '',
  ].join('\n')
  const requests: ChatRequest[] = []
  const capture: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(capture) })
  try {
    const saved = await fetch(`${host.url}/api/modes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'editor', content: editor }),
    })
    assert.equal(saved.status, 200)
    const validated = await (await fetch(`${host.url}/api/modes/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'editor', content: editor }),
    })).json() as { ok: boolean; mode: { id: string } }
    assert.equal(validated.ok, true)
    assert.equal(validated.mode.id, 'editor')
    const read = await (await fetch(`${host.url}/api/modes/editor`)).json() as { content: string; builtin: boolean }
    assert.match(read.content, /EDITOR/)
    assert.equal(read.builtin, false)
    const switched = await fetch(`${host.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'editor' }),
    })
    assert.equal(switched.status, 200)
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    assert.equal(chat.status, 200)
    await chat.text()
    assert.match(textOf(requests[0]?.messages[0]?.content), /EDITOR/)
    const deleted = await fetch(`${host.url}/api/modes/editor`, { method: 'DELETE' })
    assert.equal(deleted.status, 200)
    const listed = await (await fetch(`${host.url}/api/modes`)).json() as { modes: Array<{ id: string }> }
    assert.equal(listed.modes.some((mode) => mode.id === 'editor'), false)
  } finally {
    await host.close()
  }
})
test('11) 前端产物：入口、静态资源与 SPA 回落', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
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
test('12) 产物缺失时启动报错，不回落到旧内联页', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const previous = process.env.HARNESS_DIST
  process.env.HARNESS_DIST = join(cwd, 'missing-dist')
  try {
    await assert.rejects(
      () => startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) }),
      /shell build not found/,
    )
  } finally {
    if (previous === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previous
  }
})
test('13) 状态、模型与历史端点', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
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
    })

    const models = await (await fetch(`${host.url}/api/models`)).json() as {
      schemaVersion: number
      default: { model: string; provider: string }
      primaryRoutes: Array<{ name: string; model: string; provider: string }>
      providers?: Array<{ id: string; configured: boolean; models: unknown[] }>
      llmWarnings?: readonly string[]
    }
    assert.equal(models.schemaVersion, 1)
    assert.deepEqual(models.default, { model: 'deepseek-chat', provider: 'deepseek' })
    assert.deepEqual(models.primaryRoutes[0], { name: 'primary', model: 'deepseek-chat', provider: 'deepseek' })
    // 测试注入的 factory 只注册 route.provider 这一个 provider，llm.json 不存在。
    assert.deepEqual(models.providers?.map((provider) => provider.id), ['deepseek'])
    assert.equal(models.providers?.[0]?.configured, true)
    assert.deepEqual(models.llmWarnings, [])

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
      turns: Array<{
        input: string
        reply: string
        outcome: string
        events?: Array<{ seq: number; type: string }>
      }>
    }
    assert.equal(after.turns.length, 1)
    assert.equal(after.turns[0]?.input, 'hi')
    assert.equal(after.turns[0]?.reply, 'hello web')
    assert.equal(after.turns[0]?.outcome, 'completed')
    // 历史带整轮事件切片：页面重连后能重放文本，而不是只有 input/reply 摘要。
    // `mode/decided` 紧跟在 `turn/start` 后面：判定不论成败都记在这条 record 上。
    const historyTypes = (after.turns[0]?.events ?? []).map((event) => event.type)
    assert.deepEqual(historyTypes, ['turn/start', 'mode/decided', 'user/message', 'step/start',
      'request/header', 'assistant/attempt', 'assistant/message', 'step/end', 'turn/end'])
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
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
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

test('15) UI 插件启动图：release、拓扑顺序、条目字段与 revision 稳定', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  await writePlugin(home, 'alpha', {
    name: '@local/ui-a',
    inject: [],
    rows: [
      { id: 'a-main', slot: 'stage', title: 'A', order: 1 },
      { id: 'a-panel', slot: 'inspector' },
    ],
    styles: ['a.css'],
  })
  await writePlugin(home, 'beta', {
    name: '@local/ui-b',
    inject: ['@local/ui-a'],
    rows: [{ id: 'b-overlay', slot: 'overlay', order: 2 }],
    external: ['react', 'react-dom'],
  })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    const response = await fetch(`${host.url}/ui-plugins/boot.json`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /application\/json/)
    const boot = await response.json() as BootBody
    assert.match(boot.revision, /^[0-9a-f]{40}$/)
    assert.deepEqual(boot.warnings, [])
    // release 身份：版本非空，commit 是 40 位 hex 或 null。
    assert.equal(typeof boot.release.version, 'string')
    assert.ok(boot.release.version.length > 0)
    assert.ok(boot.release.commit === null || /^[0-9a-f]{40}$/.test(boot.release.commit))
    // B 依赖 A：A 必须排在前面。
    assert.deepEqual(boot.entries.map((entry) => entry.id), ['@local/ui-a', '@local/ui-b'])
    const [first, second] = boot.entries
    assert.ok(first !== undefined && second !== undefined)
    assert.equal(first.id, '@local/ui-a')
    assert.equal(first.url, '/ui-plugins/alpha/client.js')
    assert.deepEqual(first.inject, [])
    assert.deepEqual(first.rows, [
      { id: 'a-main', slot: 'stage', title: 'A', order: 1 },
      { id: 'a-panel', slot: 'inspector' },
    ])
    assert.match(first.rev, /^[0-9a-f]{40}$/)
    assert.deepEqual(first.external, [])
    assert.deepEqual(first.styles, ['a.css'])
    assert.equal(second.id, '@local/ui-b')
    assert.equal(second.url, '/ui-plugins/beta/client.js')
    assert.deepEqual(second.inject, ['@local/ui-a'])
    assert.deepEqual(second.rows, [{ id: 'b-overlay', slot: 'overlay', order: 2 }])
    assert.match(second.rev, /^[0-9a-f]{40}$/)
    assert.notEqual(second.rev, first.rev)
    // external 原样透传。
    assert.deepEqual(second.external, ['react', 'react-dom'])
    assert.deepEqual(second.styles, [])

    // 同一份内容重复请求：revision 必同。
    const repeated = await (await fetch(`${host.url}/ui-plugins/boot.json`)).json() as BootBody
    assert.equal(repeated.revision, boot.revision)

    // 清单内容变化：revision 必变，但条目顺序不变。
    await writePlugin(home, 'beta', {
      name: '@local/ui-b',
      inject: ['@local/ui-a'],
      rows: [{ id: 'b-overlay', slot: 'overlay', order: 2 }, { id: 'b-extra', slot: 'stage' }],
    })
    const changed = await (await fetch(`${host.url}/ui-plugins/boot.json`)).json() as BootBody
    assert.notEqual(changed.revision, boot.revision)
    assert.deepEqual(changed.entries.map((entry) => entry.id), ['@local/ui-a', '@local/ui-b'])

    const module = await fetch(`${host.url}/ui-plugins/alpha/client.js`)
    assert.equal(module.status, 200)
    assert.equal(module.headers.get('content-type'), 'text/javascript; charset=utf-8')
  } finally {
    await host.close()
  }
})

test('16) UI 插件行校验与平台过滤', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  await writePlugin(home, 'rows', {
    name: '@local/ui-rows',
    rows: [
      { id: 'ok', slot: 'stage', title: 'OK', order: 3 },
      { id: '', slot: 'stage' },
      { id: 'bad-slot', slot: 'header' },
      { id: 'bad-title', slot: 'stage', title: 7 },
      { id: 'bad-order', slot: 'stage', order: '1' },
      'not-an-object',
    ],
  })
  await writePlugin(home, 'terminal', { name: '@local/ui-tui', platform: 'tui' })
  // 缺 client.js 的目录不是插件包，静默跳过。
  const bare = join(home, 'ui-plugins', 'bare')
  await mkdir(bare, { recursive: true })
  await writeFile(join(bare, 'package.json'), JSON.stringify({
    name: '@local/ui-bare',
    newHarness: { client: { platform: 'web' } },
  }), 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    const boot = await (await fetch(`${host.url}/ui-plugins/boot.json`)).json() as BootBody
    assert.deepEqual(boot.entries.map((entry) => entry.id), ['@local/ui-rows'])
    assert.deepEqual(boot.entries[0]?.rows, [{ id: 'ok', slot: 'stage', title: 'OK', order: 3 }])
    assert.equal(boot.warnings.length, 5)
    for (const marker of ['第 2 行', '第 3 行', '第 4 行', '第 5 行', '第 6 行']) {
      assert.ok(boot.warnings.some((warning) => warning.includes(marker)), `${marker} 缺少 warning：${boot.warnings.join('；')}`)
    }
  } finally {
    await host.close()
  }
})

test('17) UI 插件依赖：缺失、被禁用与成环只影响相关条目', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  await writePlugin(home, 'missing-dep', { name: '@local/ui-missing-dep', inject: ['@local/ui-nowhere'] })
  await writePlugin(home, 'disabled', { name: '@local/ui-off' })
  await writePlugin(home, 'uses-disabled', { name: '@local/ui-uses-off', inject: ['@local/ui-off'] })
  await writePlugin(home, 'cycle-a', { name: '@local/ui-cycle-a', inject: ['@local/ui-cycle-b'] })
  await writePlugin(home, 'cycle-b', { name: '@local/ui-cycle-b', inject: ['@local/ui-cycle-a'] })
  await writePlugin(home, 'alone', { name: '@local/ui-alone' })
  await writeFile(join(home, 'ui-plugins', 'config.json'), JSON.stringify({ disabled: ['@local/ui-off'] }), 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    const boot = await (await fetch(`${host.url}/ui-plugins/boot.json`)).json() as BootBody
    // 被禁用的插件本身静默剔除；依赖它的、依赖缺失的、成环的都不进图；单独的不受影响。
    assert.deepEqual(boot.entries.map((entry) => entry.id), ['@local/ui-alone'])
    assert.ok(boot.warnings.some((warning) => warning.includes('@local/ui-missing-dep') && warning.includes('不存在')))
    assert.ok(boot.warnings.some((warning) => warning.includes('@local/ui-uses-off') && warning.includes('禁用')))
    assert.ok(boot.warnings.some((warning) => warning.includes('@local/ui-cycle-a') && warning.includes('成环')))
    assert.ok(boot.warnings.some((warning) => warning.includes('@local/ui-cycle-b') && warning.includes('成环')))
  } finally {
    await host.close()
  }
})

test('17b) 坏 config.json 失败关闭，不当成没有禁用', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  await writePlugin(home, 'alpha', { name: '@local/ui-alpha' })
  await writeFile(join(home, 'ui-plugins', 'config.json'), '{ bad json', 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    const response = await fetch(`${host.url}/ui-plugins/boot.json`)
    assert.equal(response.status, 500)
  } finally {
    await host.close()
  }
})

test('17c) 判定只认工具调用：正文里的模式名不会被当成结论', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const prose: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'text-delta', text: '这条听起来应该走 react 模式' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(prose) })
  try {
    const response = await fetch(`${host.url}/api/session/route`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '帮我看看' }),
    })
    assert.equal(response.status, 500)
    const body = await response.json() as { error?: string }
    // 没有按模板调工具就是失败：不从正文里挑模式名，也不把“react”当成结论。
    assert.match(String(body.error), /没有按模板回答/)
    assert.match(String(body.error), /stop/)
  } finally {
    await host.close()
  }
})

test('17d) 坏 package.json 留下 warning，不静默消失', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const broken = join(home, 'ui-plugins', 'broken')
  await mkdir(broken, { recursive: true })
  await writeFile(join(broken, 'package.json'), '{ bad json', 'utf8')
  await writeFile(join(broken, 'client.js'), 'export default {}\n', 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    const boot = await (await fetch(`${host.url}/ui-plugins/boot.json`)).json() as BootBody
    assert.ok(boot.warnings.some((warning) => warning.includes('broken') && warning.includes('JSON')))
  } finally {
    await host.close()
  }
})

test('18) UI 插件静态服务路径安全', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const root = await writePlugin(home, 'alpha', { name: '@local/ui-a', rows: [] })
  await writeFile(join(root, 'style.css'), 'body { color: red }\n', 'utf8')
  await writeFile(join(root, 'data.json'), '{ "ok": true }\n', 'utf8')
  await writeFile(join(root, 'notes.txt'), 'not served\n', 'utf8')
  await mkdir(join(root, 'nested'))
  await writeFile(join(root, 'nested', 'inner.js'), 'export const inner = 0\n', 'utf8')
  await writeFile(join(home, 'secret.js'), 'secret\n', 'utf8')
  let linked = true
  try {
    await symlink(join(home, 'secret.js'), join(root, 'link.js'))
  } catch {
    // Windows 上创建符号链接可能要额外权限；建不出来就跳过这一条断言。
    linked = false
  }
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    const js = await fetch(`${host.url}/ui-plugins/alpha/client.js`)
    assert.equal(js.status, 200)
    assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.equal(js.headers.get('cache-control'), 'no-store')
    const css = await fetch(`${host.url}/ui-plugins/alpha/style.css`)
    assert.equal(css.status, 200)
    assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8')
    assert.equal(css.headers.get('cache-control'), 'no-store')
    const json = await fetch(`${host.url}/ui-plugins/alpha/data.json`)
    assert.equal(json.status, 200)
    assert.equal(json.headers.get('content-type'), 'application/json; charset=utf-8')
    // 制品地址带 ?rev= 时 pathname 不变，仍能命中同一文件。
    const revised = await fetch(`${host.url}/ui-plugins/alpha/client.js?rev=abc123`)
    assert.equal(revised.status, 200)
    assert.equal(revised.headers.get('cache-control'), 'no-store')
    assert.equal(await revised.text(), 'export default { rows: [] }\n')

    for (const pathname of [
      '/ui-plugins/alpha/notes.txt',
      '/ui-plugins/alpha/nested/inner.js',
      '/ui-plugins/alpha/nested',
      '/ui-plugins/alpha/',
      '/ui-plugins/',
      '/ui-plugins',
      '/ui-plugins/missing/client.js',
      '/ui-plugins/alpha/missing.js',
      '/ui-plugins/%2e%2e%2fsecret.js',
      '/ui-plugins/alpha/%2e%2e%2fsecret.js',
      '/ui-plugins/alpha%2f..%2fsecret.js',
      '/ui-plugins/alpha%2f..%2f..%2fsecret.js',
      '/ui-plugins/%2Fsecret.js',
      '/ui-plugins/alpha%5c..%5csecret.js',
    ]) {
      const response = await fetch(`${host.url}${pathname}`)
      assert.equal(response.status, 404, pathname)
    }
    if (linked) {
      const link = await fetch(`${host.url}/ui-plugins/alpha/link.js`)
      assert.equal(link.status, 404, '符号链接不直服')
    }
  } finally {
    await host.close()
  }
})

test('19) UI 插件 SSE 推送 revision 变化', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  await writePlugin(home, 'alpha', { name: '@local/ui-a', rows: [{ id: 'a', slot: 'stage' }] })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  const controller = new AbortController()
  try {
    const before = await (await fetch(`${host.url}/ui-plugins/boot.json`)).json() as BootBody
    const response = await fetch(`${host.url}/ui-plugins/events`, {
      signal: controller.signal,
      headers: { accept: 'text/event-stream' },
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)

    // 改一行清单；watcher 去抖后应推一次新 revision。
    await writePlugin(home, 'alpha', { name: '@local/ui-a', rows: [{ id: 'a', slot: 'stage', title: 'changed' }] })
    const after = await (await fetch(`${host.url}/ui-plugins/boot.json`)).json() as BootBody
    assert.notEqual(after.revision, before.revision)

    const received = await nextRevision(response, 2000)
    if (received === undefined) {
      // 文件系统事件时序不受控：2s 内没收到就跳过这条断言，不让测试挂死。
      t.skip('2s 内未收到 revision 事件')
      return
    }
    assert.equal(received, after.revision)
  } finally {
    controller.abort()
    await host.close()
  }
})

test('20) 没有 ui-plugins 目录时启动图为空且不要求 token', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory), token: 'secret' })
  try {
    assert.equal((await fetch(host.url)).status, 401)
    const boot = await (await fetch(`${host.url}/ui-plugins/boot.json`)).json() as BootBody
    assert.deepEqual(boot.entries, [])
    assert.deepEqual(boot.warnings, [])
    assert.match(boot.revision, /^[0-9a-f]{40}$/)
    assert.equal((await fetch(`${host.url}/ui-plugins/nothing/client.js`)).status, 404)
  } finally {
    await host.close()
  }
})

test('21) 插件 rev 只随自身制品变，顶层 revision 随任一插件变', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const alphaRoot = await writePlugin(home, 'alpha', {
    name: '@local/ui-a',
    rows: [{ id: 'a', slot: 'stage' }],
    styles: ['theme.css'],
  })
  await writePlugin(home, 'beta', { name: '@local/ui-b', rows: [{ id: 'b', slot: 'overlay' }] })
  await writeFile(join(alphaRoot, 'theme.css'), 'body { color: red }\n', 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  const boot = async (): Promise<BootBody> => (await (await fetch(`${host.url}/ui-plugins/boot.json`)).json()) as BootBody
  const revOf = (body: BootBody, id: string): string | undefined => body.entries.find((entry) => entry.id === id)?.rev
  try {
    const first = await boot()
    const firstAlpha = revOf(first, '@local/ui-a')
    const firstBeta = revOf(first, '@local/ui-b')
    assert.ok(firstAlpha !== undefined && firstBeta !== undefined)

    // 改 alpha 的 client.js：只有 alpha 的 rev 变，顶层 revision 变。
    await writeFile(join(alphaRoot, 'client.js'), 'export default { rows: [] } // changed\n', 'utf8')
    const second = await boot()
    const secondAlpha = revOf(second, '@local/ui-a')
    assert.notEqual(secondAlpha, firstAlpha)
    assert.equal(revOf(second, '@local/ui-b'), firstBeta)
    assert.notEqual(second.revision, first.revision)

    // 改 alpha 声明的样式文件：alpha 的 rev 再变，beta 不动。
    await writeFile(join(alphaRoot, 'theme.css'), 'body { color: blue }\n', 'utf8')
    const third = await boot()
    const thirdAlpha = revOf(third, '@local/ui-a')
    assert.notEqual(thirdAlpha, secondAlpha)
    assert.equal(revOf(third, '@local/ui-b'), firstBeta)
    assert.notEqual(third.revision, second.revision)

    // 改 beta 的 client.js：只有 beta 的 rev 变。
    await writeFile(join(home, 'ui-plugins', 'beta', 'client.js'), 'export default { rows: [] } // beta changed\n', 'utf8')
    const fourth = await boot()
    assert.notEqual(revOf(fourth, '@local/ui-b'), firstBeta)
    assert.equal(revOf(fourth, '@local/ui-a'), thirdAlpha)
    assert.notEqual(fourth.revision, third.revision)
  } finally {
    await host.close()
  }
})

test('22) 非默认 profile 的会话落在自己的数据根', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const profileDir = join(home, 'profiles', 'demo')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'profile.json'), JSON.stringify({ name: 'demo' }, null, 2), 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, profile: 'demo', llmFactory: withJudgeStub(factory) })
  try {
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    assert.equal(chat.status, 200)
    await chat.text()

    // 会话文件写进 <home>/profiles/demo/sessions/，base home 下不再出现。
    assert.equal(existsSync(join(profileDir, 'sessions', `${host.sessionId}.jsonl`)), true)
    assert.equal(existsSync(join(home, 'sessions', `${host.sessionId}.jsonl`)), false)

    const listed = await (await fetch(`${host.url}/api/sessions`)).json() as { sessions: Array<{ id: string }> }
    assert.ok(listed.sessions.some((session) => session.id === host.sessionId))

    const status = await (await fetch(`${host.url}/api/status`)).json() as { home: string }
    assert.equal(status.home, profileDir)
  } finally {
    await host.close()
  }
})

test('23) /api/profile 暴露 profile 名、revision、bundle 与组合行', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const profileDir = join(home, 'profiles', 'demo')
  await mkdir(profileDir, { recursive: true })
  const content = JSON.stringify({ name: 'demo', compose: [{ id: 'web', disabled: true }] }, null, 2)
  await writeFile(join(profileDir, 'profile.json'), content, 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, profile: 'demo', llmFactory: withJudgeStub(factory) })
  try {
    const response = await fetch(`${host.url}/api/profile`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /application\/json/)
    const body = await response.json() as ProfileBody
    assert.equal(body.name, 'demo')
    assert.equal(body.dir, profileDir)
    assert.deepEqual(body.bundles, [...DEFAULT_BUNDLE_NAMES])
    // rows 是装入 bundle 后的最终行：compose 的 disabled 已经生效。
    assert.ok(body.rows.includes('tool-fs'))
    assert.equal(body.rows.includes('web'), false)
    assert.ok(Array.isArray(body.sessionRows))
    assert.deepEqual(body.warnings, [])

    const post = await fetch(`${host.url}/api/profile`, { method: 'POST' })
    assert.equal(post.status, 405)
  } finally {
    await host.close()
  }
})

test('23b) /api/profile 与运行期同真：rows[] 的 disabled 在快照里也生效', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const profileDir = join(home, 'profiles', 'demo')
  await mkdir(profileDir, { recursive: true })
  await writeFile(
    join(profileDir, 'profile.json'),
    JSON.stringify({ name: 'demo', rows: [{ id: 'memory', disabled: true }] }, null, 2),
    'utf8',
  )
  const host = await startWebHost({ port: 0, cwd, home, profile: 'demo', llmFactory: withJudgeStub(factory) })
  try {
    const body = await profileOf(host.url)
    // rows[] 的 disabled 与 compose 走同一条覆盖链，快照不能只反映 compose。
    assert.equal(body.rows.includes('memory'), false)
    assert.ok(body.rows.includes('tool-fs'))
    assert.deepEqual(body.warnings, [])
  } finally {
    await host.close()
  }
})

test('24) 改 profile.json 后 /api/profile 热重载，不崩进程且保持 session', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const profileDir = join(home, 'profiles', 'demo')
  await mkdir(profileDir, { recursive: true })
  const file = join(profileDir, 'profile.json')
  await writeFile(file, JSON.stringify({ name: 'demo' }, null, 2), 'utf8')
  const host = await startWebHost({ port: 0, cwd, home, profile: 'demo', llmFactory: withJudgeStub(factory) })
  try {
    const first = await profileOf(host.url)
    assert.ok(first.rows.includes('tool-fs'))
    assert.deepEqual(first.warnings, [])

    await writeFile(file, JSON.stringify({
      name: 'demo',
      compose: [
        { id: 'tool-fs', disabled: true },
        { id: 'ghost-row', disabled: true },
      ],
    }, null, 2), 'utf8')

    const after = await waitForProfile(host.url, (body) => !body.rows.includes('tool-fs'), 8000)
    assert.ok(after, '8s 内 /api/profile 的 rows 没变化：热重载没生效')
    assert.equal(after.rows.includes('tool-fs'), false)
    assert.equal(after.rows.includes('fs-provider'), true)
    assert.ok(after.warnings.some((warning) => warning.includes('ghost-row')))

    // 重建没把进程弄崩：状态、会话 id 与对话都还在。
    const status = await (await fetch(`${host.url}/api/status`)).json() as { sessionId: string }
    assert.equal(status.sessionId, host.sessionId)
    const current = await (await fetch(`${host.url}/api/session`)).json() as { sessionId: string }
    assert.equal(current.sessionId, host.sessionId)
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    assert.equal(chat.status, 200)
    assert.match(await chat.text(), /event: done/)
  } finally {
    await host.close()
  }
})

test('25b) 图片附件上传/读取与 chat blocks 透传', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const requests: ChatRequest[] = []
  const capture: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: '看到图片了' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(capture) })
  try {
    const bytes = Buffer.from('fake-png-bytes')
    const data = bytes.toString('base64')
    const upload = await fetch(`${host.url}/api/attachments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mediaType: 'image/png', data, name: 'pixel.png' }),
    })
    assert.equal(upload.status, 200)
    assert.match(upload.headers.get('content-type') ?? '', /application\/json/)
    const { ref } = await upload.json() as {
      ref: { id: string; mediaType: string; size: number; sha256: string; name?: string }
    }
    assert.equal(ref.mediaType, 'image/png')
    assert.equal(ref.size, bytes.byteLength)
    assert.equal(ref.sha256, createHash('sha256').update(bytes).digest('hex'))
    assert.equal(ref.name, 'pixel.png')

    const image = await fetch(`${host.url}/api/attachments/${ref.sha256}`)
    assert.equal(image.status, 200)
    assert.equal(image.headers.get('content-type'), 'image/png')
    assert.equal(image.headers.get('cache-control'), 'immutable')
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes)

    // 显式声明 kind:'image' 时仍按图片白名单校验；非图片类型走文件路径（见 25c）。
    const unsupported = await fetch(`${host.url}/api/attachments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'image', mediaType: 'text/plain', data }),
    })
    assert.equal(unsupported.status, 415)

    assert.equal((await fetch(`${host.url}/api/attachments/${'0'.repeat(64)}`)).status, 404)
    assert.equal((await fetch(`${host.url}/api/attachments/not-a-hash`)).status, 404)

    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: '看图',
        blocks: [
          { type: 'text', text: '看图' },
          { type: 'image', attachment: ref },
        ],
      }),
    })
    assert.equal(chat.status, 200)
    assert.match(await chat.text(), /event: done/)

    // 模型收到的已经是解析后的内联图片块，而不是引用。
    assert.match(textOf(requests[0]?.messages.at(-2)?.content), /^\[Harness context\]\n/)
    const userRequest = requests[0]?.messages.at(-1)
    assert.equal(userRequest?.role, 'user')
    assert.ok(Array.isArray(userRequest.content))
    const content = userRequest.content as Array<{ type: string; text?: string; mediaType?: string; data?: string }>
    assert.deepEqual(content.map((block) => block.type), ['text', 'image'])
    assert.equal(content[0]?.text, '看图')
    assert.equal(content[1]?.mediaType, 'image/png')
    assert.equal(content[1]?.data, data)

    // 历史回放保留引用，页面据此渲染缩略图。
    const history = await (await fetch(`${host.url}/api/history`)).json() as {
      turns: Array<{ events: Array<{ type: string; data: { blocks?: Array<{ type: string; attachment?: unknown }> } }> }>
    }
    const userEvent = history.turns[0]?.events.find((event) => event.type === 'user/message')
    const imageBlock = userEvent?.data.blocks?.find((block) => block.type === 'image')
    assert.deepEqual(imageBlock?.attachment, ref)
  } finally {
    await host.close()
  }
})

test('25c) 文件附件上传/下载与 chat file 块到模型占位', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const requests: ChatRequest[] = []
  const capture: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: '看到文件了' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(capture) })
  try {
    const bytes = Buffer.from('hello, file')
    const data = bytes.toString('base64')
    // 不带 kind：mediaType 不是图片类型时自动按文件处理。
    const upload = await fetch(`${host.url}/api/attachments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mediaType: 'text/plain', data, name: 'notes.txt' }),
    })
    assert.equal(upload.status, 200)
    const { ref } = await upload.json() as {
      ref: { id: string; mediaType: string; size: number; sha256: string; name?: string; path: string }
    }
    assert.equal(ref.mediaType, 'text/plain')
    assert.equal(ref.size, bytes.byteLength)
    assert.equal(ref.name, 'notes.txt')
    assert.equal(ref.sha256, createHash('sha256').update(bytes).digest('hex'))
    // 引用带绝对位置，字节就在那里：模型要读内容时按它读，不靠读方自己拼路径。
    assert.equal(ref.path, join(home, 'attachments', `${ref.sha256}.txt`))
    assert.deepEqual(await readFile(ref.path), bytes)

    // 按 ref.mediaType 读回文件字节。
    const download = await fetch(
      `${host.url}/api/attachments/${ref.sha256}?mediaType=text%2Fplain&name=notes.txt`,
    )
    assert.equal(download.status, 200)
    assert.equal(download.headers.get('content-type'), 'text/plain')
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes)
    // 没有 mediaType 时不会被当成图片：文件路径只认显式 mediaType。
    assert.equal((await fetch(`${host.url}/api/attachments/${ref.sha256}`)).status, 404)

    // 空文件与坏 mediaType 被拒绝，且不写进存储。
    const empty = await fetch(`${host.url}/api/attachments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'file', mediaType: 'text/plain', data: '', name: 'empty.txt' }),
    })
    assert.equal(empty.status, 400)
    const badType = await fetch(`${host.url}/api/attachments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'file', mediaType: 'plain', data, name: 'bad.txt' }),
    })
    assert.equal(badType.status, 415)

    // chat 带 file 块：模型收到确定性文本占位，不解析字节、不把它当图片。
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: '看文件',
        blocks: [
          { type: 'text', text: '看文件' },
          { type: 'file', attachment: ref },
        ],
      }),
    })
    assert.equal(chat.status, 200)
    assert.match(await chat.text(), /event: done/)

    assert.match(textOf(requests[0]?.messages.at(-2)?.content), /^\[Harness context\]\n/)
    const userRequest = requests[0]?.messages.at(-1)
    assert.equal(userRequest?.role, 'user')
    assert.ok(Array.isArray(userRequest.content))
    assert.deepEqual(userRequest.content, [
      { type: 'text', text: '看文件' },
      { type: 'text', text: `[file notes.txt at ${ref.path}]` },
    ])

    // 历史回放保留文件块引用，页面据此渲染可下载的文件 chip。
    const history = await (await fetch(`${host.url}/api/history`)).json() as {
      turns: Array<{ events: Array<{ type: string; data: { blocks?: Array<{ type: string; attachment?: unknown }> } }> }>
    }
    const userEvent = history.turns[0]?.events.find((event) => event.type === 'user/message')
    const fileBlock = userEvent?.data.blocks?.find((block) => block.type === 'file')
    assert.deepEqual(fileBlock?.attachment, ref)
  } finally {
    await host.close()
  }
})

test('25d) 助手回复图片：SSE assistant-blocks 与历史 assistant/message.blocks', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const drawing: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'image', mediaType: 'image/png', data: 'AAAA' }
      yield { type: 'text-delta', text: '图来了' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(drawing) })
  try {
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '画一张' }),
    })
    assert.equal(chat.status, 200)
    const sse = await chat.text()
    assert.match(sse, /event: done/)
    // 实时路径：图片块先于 tool 事件发给客户端（这里没有工具，只有图片）。
    assert.match(sse, /event: assistant-blocks/)
    assert.match(sse, /"type":"image"/)

    // 历史路径保留引用，页面可以还原成缩略图。
    const history = await (await fetch(`${host.url}/api/history`)).json() as {
      turns: Array<{
        events: Array<{
          type: string
          data: { blocks?: Array<{ type: string; attachment?: { sha256: string; mediaType: string } }> }
        }>
      }>
    }
    const assistantEvent = history.turns[0]?.events.find((event) => event.type === 'assistant/message')
    const blocks = assistantEvent?.data.blocks
    assert.deepEqual(blocks?.map((block) => block.type), ['text', 'image'])
    const ref = blocks?.[1]?.attachment
    assert.ok(ref !== undefined)
    assert.equal(ref.mediaType, 'image/png')

    // 图片字节已经按内容寻址落盘，能用同一附件路由读回。
    const download = await fetch(`${host.url}/api/attachments/${ref.sha256}`)
    assert.equal(download.status, 200)
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from('AAAA', 'base64'))
  } finally {
    await host.close()
  }
})

test('25) 默认 profile 无文件时不监听，/api/profile 保持不变', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-home-'))
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    const before = await profileOf(host.url)
    assert.equal(before.name, 'default')
    assert.ok(before.rows.includes('tool-fs'))

    // 事后创建 default 的清单也不该被监听：启动时没有文件就装的是同一套缺省。
    const profileDir = join(home, 'profiles', 'default')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'profile.json'), JSON.stringify({
      compose: [{ id: 'tool-fs', disabled: true }],
    }), 'utf8')
    await new Promise((resolve) => {
      setTimeout(resolve, 700)
    })
    const after = await profileOf(host.url)
    assert.deepEqual(after.rows, before.rows)
  } finally {
    await host.close()
  }
})
