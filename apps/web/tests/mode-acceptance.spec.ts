/**
 * Web 宿主模式 API 的独立验收测试：只按公开 HTTP 契约判断。
 *
 * 覆盖：内置模式列表、validate 成功/失败、保存文件模式后列表与会话快照、
 * 删除文件/内置模式、已移除的 /api/attach，以及产物缺失时启动报错。
 */

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderFactory } from '@new-harness/llm'
import { startWebHost } from '../src/server.ts'

// 测试不构建 apps/client：在启动 host 之前把 HARNESS_DIST 指向一个自带最小入口的目录。
const distDir = await mkdtemp(join(tmpdir(), 'harness-mode-web-dist-'))
await writeFile(
  join(distDir, 'index.html'),
  '<!doctype html><html><body><div id="root"></div></body></html>\n',
  'utf8',
)
process.env.HARNESS_DIST = distDir
after(async () => {
  await rm(distDir, { recursive: true, force: true })
})

/** 固定回一段文本的 provider；这些用例只走模式 API，不需要真实模型。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'web mode ok' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/** 一条用例独占的 cwd 与 home。 */
interface TestDirs {
  readonly cwd: string
  readonly home: string
}

/** 文件模式的固定名与内容，供 validate / 保存 / 建会话共用。 */
const FILE_MODE_NAME = 'saved-mode'
const FILE_MODE_CONTENT = [
  '---',
  'skeleton:',
  '  - id: plan',
  '    think: 先计划。',
  '  - id: work',
  '    react: {}',
  '---',
  '保存的模式正文。',
  '',
].join('\n')

/** `/api/modes` 的响应体。 */
interface ModesBody {
  readonly modes: Array<{
    readonly name: string
    readonly builtin: boolean
    readonly nodes?: number
  }>
}

/** `/api/sessions` 的响应体里与模式相关的字段。 */
interface SessionsBody {
  readonly sessions: Array<{
    readonly id: string
    readonly preset?: string
    readonly skeleton?: Array<{ readonly id?: string; readonly kind?: string }>
  }>
}

/**
 * 建一个临时 cwd 与 home。
 * @returns 两个目录的绝对路径。
 */
async function makeDirs(): Promise<TestDirs> {
  return {
    cwd: await mkdtemp(join(tmpdir(), 'harness-mode-web-cwd-')),
    home: await mkdtemp(join(tmpdir(), 'harness-mode-web-home-')),
  }
}

/**
 * 删除一条用例的临时目录。
 * @param dirs - 用例目录。
 */
async function removeDirs(dirs: TestDirs): Promise<void> {
  await rm(dirs.cwd, { recursive: true, force: true })
  await rm(dirs.home, { recursive: true, force: true })
}

/**
 * 发一个 JSON POST。
 * @param url - 完整 URL。
 * @param body - 请求体。
 * @returns 响应。
 */
async function postJson(url: string, body: unknown): Promise<Response> {
  return await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/**
 * 启动一个 Web host 并跑一条用例，结束后关闭 host 并删临时目录。
 * @param body - 用例主体。
 */
async function withHost(body: (url: string) => Promise<void>): Promise<void> {
  const dirs = await makeDirs()
  const host = await startWebHost({ port: 0, cwd: dirs.cwd, home: dirs.home, llmFactory: factory })
  try {
    await body(host.url)
  } finally {
    await host.close()
    await removeDirs(dirs)
  }
}

// ---------------------------------------------------------------------------
// G1. 内置模式列表
// ---------------------------------------------------------------------------

test('G1) /api/modes 列出四个内置模式且 builtin=true', async () => {
  await withHost(async (url) => {
    const response = await fetch(`${url}/api/modes`)
    assert.equal(response.status, 200)
    const body = await response.json() as ModesBody
    const builtins = ['react', 'think-gate', 'plan-execute', 'review-critic']
    for (const name of builtins) {
      const entry = body.modes.find((mode) => mode.name === name)
      assert.ok(entry, `缺少内置模式 ${name}`)
      assert.equal(entry.builtin, true, `${name} 应标记为 builtin`)
    }
  })
})

// ---------------------------------------------------------------------------
// G2. validate
// ---------------------------------------------------------------------------

test('G2) validate 拒绝空骨架返回 400，接受好骨架返回 200', async () => {
  await withHost(async (url) => {
    const bad = await postJson(`${url}/api/modes/validate`, {
      name: 'bad-mode',
      content: '---\nskeleton: []\n---\n正文\n',
    })
    assert.equal(bad.status, 400)
    const badBody = await bad.json() as { ok: boolean; error?: string }
    assert.equal(badBody.ok, false)
    assert.match(badBody.error ?? '', /skeleton/, '错误消息应指出 skeleton 字段')

    const good = await postJson(`${url}/api/modes/validate`, {
      name: FILE_MODE_NAME,
      content: FILE_MODE_CONTENT,
    })
    assert.equal(good.status, 200)
    const goodBody = await good.json() as {
      ok: boolean
      mode?: { skeleton?: Array<{ id?: string; kind?: string }> }
    }
    assert.equal(goodBody.ok, true)
    const skeleton = goodBody.mode?.skeleton ?? []
    assert.deepEqual(skeleton.map((node) => node.id), ['plan', 'work'])
    assert.deepEqual(skeleton.map((node) => node.kind), ['think', 'react'])
  })
})

// ---------------------------------------------------------------------------
// G3. 保存文件模式 → 列表 → 建会话 → 会话列表快照
// ---------------------------------------------------------------------------

test('G3) 保存文件模式后列表 builtin=false，按它建会话后 /api/sessions 带 preset 与 skeleton', async () => {
  await withHost(async (url) => {
    const saved = await postJson(`${url}/api/modes`, { name: FILE_MODE_NAME, content: FILE_MODE_CONTENT })
    assert.equal(saved.status, 200)

    const read = await fetch(`${url}/api/modes/${FILE_MODE_NAME}`)
    assert.equal(read.status, 200)
    const readBody = await read.json() as { name: string; content: string }
    assert.equal(readBody.name, FILE_MODE_NAME)
    assert.equal(readBody.content, FILE_MODE_CONTENT)

    const listed = await (await fetch(`${url}/api/modes`)).json() as ModesBody
    const fileEntry = listed.modes.find((mode) => mode.name === FILE_MODE_NAME)
    assert.ok(fileEntry, '保存后的文件模式应出现在列表里')
    assert.equal(fileEntry.builtin, false, '文件模式不应被标记为 builtin')

    const created = await postJson(`${url}/api/session`, { preset: FILE_MODE_NAME })
    assert.equal(created.status, 200)
    const createdBody = await created.json() as { sessionId: string }
    assert.equal(typeof createdBody.sessionId, 'string')

    const sessions = await (await fetch(`${url}/api/sessions`)).json() as SessionsBody
    const session = sessions.sessions.find((entry) => entry.id === createdBody.sessionId)
    assert.ok(session, '新建的会话应出现在 /api/sessions')
    assert.equal(session.preset, FILE_MODE_NAME)
    const skeleton = session.skeleton ?? []
    assert.deepEqual(skeleton.map((node) => node.id), ['plan', 'work'])
    assert.deepEqual(skeleton.map((node) => node.kind), ['think', 'react'])
  })
})

// ---------------------------------------------------------------------------
// G4. 删除文件模式与内置模式
// ---------------------------------------------------------------------------

test('G4) 删除文件模式 deleted=true，删除内置 react deleted=false', async () => {
  await withHost(async (url) => {
    const saved = await postJson(`${url}/api/modes`, { name: FILE_MODE_NAME, content: FILE_MODE_CONTENT })
    assert.equal(saved.status, 200)

    const deletedFile = await fetch(`${url}/api/modes/${FILE_MODE_NAME}`, { method: 'DELETE' })
    assert.equal(deletedFile.status, 200)
    assert.deepEqual(await deletedFile.json(), { deleted: true })
    const afterDelete = await (await fetch(`${url}/api/modes`)).json() as ModesBody
    assert.equal(afterDelete.modes.some((mode) => mode.name === FILE_MODE_NAME), false)

    const deletedBuiltin = await fetch(`${url}/api/modes/react`, { method: 'DELETE' })
    assert.equal(deletedBuiltin.status, 200)
    assert.deepEqual(await deletedBuiltin.json(), { deleted: false })

    const stillListed = await (await fetch(`${url}/api/modes`)).json() as ModesBody
    const react = stillListed.modes.find((mode) => mode.name === 'react')
    assert.ok(react, '内置 react 删除文件后仍应可用')
    assert.equal(react.builtin, true)
  })
})

// ---------------------------------------------------------------------------
// G5. 已移除的 /api/attach
// ---------------------------------------------------------------------------

test('G5) /api/attach 已移除，返回 404', async () => {
  await withHost(async (url) => {
    const response = await fetch(`${url}/api/attach?name=note.txt`, { method: 'POST', body: 'hello' })
    assert.equal(response.status, 404)
  })
})

// ---------------------------------------------------------------------------
// G6. 产物缺失时启动报错
// ---------------------------------------------------------------------------

test('G6) HARNESS_DIST 指向缺失目录时 startWebHost 抛缺产物错误', async () => {
  const dirs = await makeDirs()
  const previous = process.env.HARNESS_DIST
  process.env.HARNESS_DIST = join(dirs.cwd, 'missing-dist')
  try {
    await assert.rejects(
      () => startWebHost({ port: 0, cwd: dirs.cwd, home: dirs.home, llmFactory: factory }),
      /client build not found/,
    )
  } finally {
    if (previous === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previous
    await removeDirs(dirs)
  }
})
