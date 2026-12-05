/**
 * 跨站写请求回归（host API 层）：外来 Origin / Sec-Fetch-Site 必须在鉴权与
 * 业务处理之前被 403；同源与非浏览器 JSON 仍可用；审批 id 不可猜，
 * 且回应必须绑定会话。
 *
 * 用真实 createHarness + 真实 HTTP server，只把 LLM provider 换成固定回复；
 * approval broker、路由与文件写入都是生产实现。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { access, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import { createApprovalBroker, createHarnessApi } from '../src/index.ts'
import type { HarnessApiOptions } from '../src/index.ts'

/** 固定回复的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'CSRF OK' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/** 启动 harness 与 API server。 */
async function boot(extra: Partial<HarnessApiOptions> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-csrf-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-csrf-home-'))
  const harness: Harness = await createHarness({ cwd, home, llmFactory: factory })
  const api = createHarnessApi({ harness, ...extra })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    harness,
    home,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.dispose()
    },
  }
}

/** 发一个 POST；headers 由调用方决定是否带 Origin/Sec-Fetch-Site。 */
async function post(url: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; text: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: response.status, text: await response.text() }
}

test('外来 Origin / Sec-Fetch-Site 的写请求 403；同源与非浏览器请求可用', async () => {
  const broker = createApprovalBroker()
  const host = await boot({ approvalBroker: broker })
  try {
    // 1) 外来 Origin：即使 content-type 是 application/json 也必须 403。
    const crossOrigin = await post(
      `${host.url}/api/approval`,
      { id: 'approval-1', allow: true },
      { origin: 'http://evil.example' },
    )
    assert.equal(crossOrigin.status, 403)
    assert.match(crossOrigin.text, /cross-site request rejected/)

    // 2) Sec-Fetch-Site: cross-site（没有 Origin）同样 403。
    const crossSite = await post(
      `${host.url}/api/approval`,
      { id: 'approval-1', allow: true },
      { 'sec-fetch-site': 'cross-site' },
    )
    assert.equal(crossSite.status, 403)

    // 3) 同源 JSON 与非浏览器 JSON（curl/SDK，无 Origin）都放行到业务层。
    const sameOrigin = await post(
      `${host.url}/api/approval`,
      { id: 'approval-1', allow: true },
      { origin: host.url },
    )
    assert.equal(sameOrigin.status, 200)
    assert.equal((JSON.parse(sameOrigin.text) as { resolved: boolean }).resolved, false)

    const nonBrowser = await post(`${host.url}/api/approval`, { id: 'approval-1', allow: true }, {})
    assert.equal(nonBrowser.status, 200)
    // id 不是自增：approval-1 猜不中。
    assert.equal((JSON.parse(nonBrowser.text) as { resolved: boolean }).resolved, false)

    // 4) 会话绑定：挂起项带 sessionId 时，回应必须带同一会话。
    let promptId = ''
    const off = broker.onPrompt((prompt) => { promptId = prompt.id })
    const pending = broker.ask({ kind: 'command', command: 'echo x', cwd: '.', sessionId: host.harness.sessionId })
    off()
    assert.match(promptId, /^[0-9a-f-]{36}$/, 'approval id 应是 randomUUID')
    const wrongSession = await post(`${host.url}/api/approval`, { id: promptId, allow: true }, { origin: host.url })
    assert.equal((JSON.parse(wrongSession.text) as { resolved: boolean }).resolved, false)
    const rightSession = await post(
      `${host.url}/api/approval`,
      { id: promptId, allow: true },
      { origin: host.url, 'x-session-id': host.harness.sessionId },
    )
    assert.equal((JSON.parse(rightSession.text) as { resolved: boolean }).resolved, true)
    assert.equal(await pending, true)
  } finally {
    await host.close()
  }
})

test('跨站 POST /api/modes 不落盘', async () => {
  const written: string[] = []
  const outDir = await mkdtemp(join(tmpdir(), 'harness-csrf-modes-'))
  const host = await boot({
    saveMode: async (id: string, content: string) => {
      await writeFile(join(outDir, `${id}.md`), content, 'utf8')
      written.push(id)
      return {
        id,
        capabilities: { model: { required: true } },
        organization: { kind: 'single' },
      }
    },
  })
  try {
    const crossOrigin = await post(
      `${host.url}/api/modes`,
      { id: 'csrf-probe', content: 'id: csrf-probe\n' },
      { origin: 'http://evil.example' },
    )
    assert.equal(crossOrigin.status, 403)
    assert.deepEqual(written, [])
    await assert.rejects(() => access(join(outDir, 'csrf-probe.md')))

    // 同源写请求仍然工作，证明 403 不是把路由整个关掉。
    const sameOrigin = await post(
      `${host.url}/api/modes`,
      { id: 'csrf-probe', content: 'id: csrf-probe\n' },
      { origin: host.url },
    )
    assert.equal(sameOrigin.status, 200)
    assert.deepEqual(written, ['csrf-probe'])
  } finally {
    await host.close()
  }
})
