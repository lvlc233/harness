/**
 * 会话级模型选择的契约测试：真实 web host + 脚本 provider。
 *
 * 覆盖：`POST /api/session/model` 的校验与生效、切换从下一次请求开始、正在流式
 * 执行的请求保持启动时的选择、会话头持久化与重开恢复、节点级 provider/model
 * 优先于会话选择，以及状态/目录/会话列表报告当前选择。
 *
 * 只有 LLM provider 是测试替身；HTTP 路由、会话、持久化、loop 与恢复都是生产实现。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelRoute, ProviderFactory } from '@new-harness/llm'
import { startWebHost } from '../src/server.ts'
import { makeDistFixture } from './dist-fixture.ts'

// 测试不构建 apps/client：用夹具产物让 host 有页面可服务。
process.env.HARNESS_DIST = await makeDistFixture()

/** 一条 SSE 帧。 */
interface SseFrame {
  /** 事件名。 */
  readonly event: string
  /** 已解析的 JSON 数据。 */
  readonly data: Record<string, unknown>
}

/** 一步的 `request/header` 里与模型选择有关的字段。 */
interface RequestHeader {
  /** provider。 */
  readonly provider: string
  /** 模型。 */
  readonly model: string
  /** 生效的推理力度；没有时省略。 */
  readonly reasoningEffort?: string
}

/** 一个用例独占的 cwd 与 home。 */
interface TestDirs {
  /** 工作目录。 */
  readonly cwd: string
  /** harness home。 */
  readonly home: string
}

/**
 * 建一个临时 cwd 与 home。
 * @returns 两个目录的绝对路径。
 */
async function makeDirs(): Promise<TestDirs> {
  return {
    cwd: await mkdtemp(join(tmpdir(), 'harness-model-web-cwd-')),
    home: await mkdtemp(join(tmpdir(), 'harness-model-web-home-')),
  }
}

/**
 * 记录每次调用收到的 route、固定回一段文本的 provider 工厂。
 * @returns 工厂与它收到的 route 列表。
 */
function recordingProvider(): { factory: ProviderFactory; calls: ModelRoute[] } {
  const calls: ModelRoute[] = []
  const factory: ProviderFactory = (route) => ({
    async *stream() {
      calls.push({ provider: route.provider, model: route.model })
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  return { factory, calls }
}

/**
 * 第一段流先吐一个 delta，等调用方放行后才结束；用来在流式期间做切换。
 * @returns 工厂、收到的 route、第一次调用开始与放行用的句柄。
 */
function gatedProvider(): {
  factory: ProviderFactory
  calls: ModelRoute[]
  started: Promise<void>
  release: () => void
} {
  const calls: ModelRoute[] = []
  let markStarted = (): void => {}
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  let releaseGate = (): void => {}
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  let first = true
  const factory: ProviderFactory = (route) => ({
    async *stream() {
      calls.push({ provider: route.provider, model: route.model })
      if (first) {
        first = false
        markStarted()
        yield { type: 'text-delta', text: 'thinking' }
        await gate
      }
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  return { factory, calls, started, release: () => releaseGate() }
}

/**
 * 解析一段 SSE block。
 * @param block - 以空行分隔的一段。
 * @returns 帧；没有 data 时为 undefined。
 */
function parseFrame(block: string): SseFrame | undefined {
  let event = 'message'
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event: ')) event = line.slice(7)
    else if (line.startsWith('data: ')) data.push(line.slice(6))
  }
  if (data.length === 0) return undefined
  try {
    return { event, data: JSON.parse(data.join('\n')) as Record<string, unknown> }
  } catch {
    return undefined
  }
}

/**
 * 读完一条 chat SSE。
 * @param response - `/api/chat` 的响应。
 * @returns 收到的全部帧。
 */
async function readChat(response: Response): Promise<SseFrame[]> {
  const body = response.body
  if (body === null) throw new Error('chat response has no body')
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const frames: SseFrame[] = []
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.indexOf('\n\n')
      while (index >= 0) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const frame = parseFrame(block)
        if (frame !== undefined) frames.push(frame)
        index = buffer.indexOf('\n\n')
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return frames
}

/**
 * 发一条消息并读完它的 SSE。
 * @param url - host 根地址。
 * @param sessionId - 目标会话 id。
 * @param message - 用户消息。
 * @returns 收到的全部帧。
 */
async function chat(url: string, sessionId: string, message: string): Promise<SseFrame[]> {
  const response = await fetch(`${url}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
    body: JSON.stringify({ message }),
  })
  assert.equal(response.status, 200)
  return await readChat(response)
}

/**
 * 切换模型选择。
 * @param url - host 根地址。
 * @param sessionId - 目标会话 id。
 * @param body - provider / model / 可选 reasoningEffort。
 * @returns 响应。
 */
async function selectModel(
  url: string,
  sessionId: string,
  body: { provider?: unknown; model?: unknown; reasoningEffort?: unknown },
): Promise<Response> {
  return await fetch(`${url}/api/session/model`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
    body: JSON.stringify(body),
  })
}

/**
 * 从 `/api/history` 取每步的请求头。
 * @param url - host 根地址。
 * @returns 按步顺序排列的请求头。
 */
async function requestHeaders(url: string): Promise<RequestHeader[]> {
  const body = await (await fetch(`${url}/api/history`)).json() as {
    turns: Array<{ events: Array<{ type: string; data: Record<string, unknown> }> }>
  }
  const headers: RequestHeader[] = []
  for (const turn of body.turns) {
    for (const event of turn.events) {
      if (event.type !== 'request/header') continue
      headers.push({
        provider: String(event.data.provider),
        model: String(event.data.model),
        ...(typeof event.data.reasoningEffort === 'string'
          ? { reasoningEffort: event.data.reasoningEffort }
          : {}),
      })
    }
  }
  return headers
}

/**
 * 读会话文件第一行里的会话头元数据。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @returns header 的 `session` 字段。
 */
async function sessionMeta(home: string, sessionId: string): Promise<Record<string, unknown>> {
  const text = await readFile(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8')
  const header = JSON.parse(text.split('\n', 1)[0] ?? '{}') as { session?: Record<string, unknown> }
  return header.session ?? {}
}

test('1) 切换模型后下一次请求生效，状态/目录/会话列表都报告当前选择', async () => {
  const { cwd, home } = await makeDirs()
  const provider = recordingProvider()
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: provider.factory })
  try {
    const switched = await selectModel(host.url, host.sessionId, {
      provider: 'deepseek',
      model: 'scripted-b',
      reasoningEffort: 'low',
    })
    assert.equal(switched.status, 200)
    const switchedBody = await switched.json() as { selection?: Record<string, unknown> }
    assert.deepEqual(switchedBody.selection, {
      provider: 'deepseek',
      model: 'scripted-b',
      reasoningEffort: 'low',
    })

    const session = await (await fetch(`${host.url}/api/session`)).json() as {
      selection?: Record<string, unknown>
    }
    assert.deepEqual(session.selection, {
      provider: 'deepseek',
      model: 'scripted-b',
      reasoningEffort: 'low',
    })

    const status = await (await fetch(`${host.url}/api/status`)).json() as {
      provider: string
      model: string
    }
    assert.equal(status.provider, 'deepseek')
    assert.equal(status.model, 'scripted-b')

    const models = await (await fetch(`${host.url}/api/models`)).json() as {
      selection?: Record<string, unknown>
    }
    assert.deepEqual(models.selection, {
      provider: 'deepseek',
      model: 'scripted-b',
      reasoningEffort: 'low',
    })

    const frames = await chat(host.url, host.sessionId, '用新模型回答')
    assert.equal(frames.at(-1)?.event, 'done')
    // 这一轮只有一次模型调用，request/header 与 provider 收到的 route 都必须是新模型。
    assert.deepEqual(provider.calls, [{ provider: 'deepseek', model: 'scripted-b' }])
    assert.deepEqual(await requestHeaders(host.url), [
      { provider: 'deepseek', model: 'scripted-b', reasoningEffort: 'low' },
    ])

    // 会话列表带当前选择：刷新页面不用打开会话正文就能显示模型。
    const sessions = await (await fetch(`${host.url}/api/sessions`)).json() as {
      sessions: Array<Record<string, unknown>>
    }
    const row = sessions.sessions.find((entry) => entry.id === host.sessionId)
    assert.ok(row, '当前会话应出现在 /api/sessions')
    assert.equal(row.provider, 'deepseek')
    assert.equal(row.model, 'scripted-b')
    assert.equal(row.reasoningEffort, 'low')

    // 去掉 reasoningEffort 的选择会清掉会话级覆盖。
    const cleared = await selectModel(host.url, host.sessionId, {
      provider: 'deepseek',
      model: 'scripted-b',
    })
    assert.equal(cleared.status, 200)
    assert.deepEqual((await cleared.json() as { selection?: Record<string, unknown> }).selection, {
      provider: 'deepseek',
      model: 'scripted-b',
    })
    const meta = await sessionMeta(home, host.sessionId)
    assert.equal(meta.provider, 'deepseek')
    assert.equal(meta.model, 'scripted-b')
    assert.equal('reasoningEffort' in meta, false, '省略 reasoningEffort 时应清掉会话级覆盖')
  } finally {
    await host.close()
  }
})

test('2) 正在流式执行的请求保持启动时的选择，切换从不影响它', async () => {
  const { cwd, home } = await makeDirs()
  const provider = gatedProvider()
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: provider.factory })
  try {
    const responsePromise = fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': host.sessionId },
      body: JSON.stringify({ message: '慢慢回答' }),
    })
    // 第一段流已经开始（请求已构造、header 已写）时切换模型。
    await provider.started
    const switched = await selectModel(host.url, host.sessionId, {
      provider: 'deepseek',
      model: 'switched-model',
      reasoningEffort: 'medium',
    })
    assert.equal(switched.status, 200)
    provider.release()
    const frames = await readChat(await responsePromise)
    assert.equal(frames.at(-1)?.event, 'done')

    // 正在执行的那次请求仍用启动时的模型，且没有被重建。
    assert.deepEqual(provider.calls, [{ provider: 'deepseek', model: 'deepseek-chat' }])
    assert.deepEqual(await requestHeaders(host.url), [{ provider: 'deepseek', model: 'deepseek-chat' }])

    // 下一条消息开始用新选择。
    await chat(host.url, host.sessionId, '再回答一次')
    assert.deepEqual(provider.calls.at(-1), { provider: 'deepseek', model: 'switched-model' })
    assert.deepEqual(await requestHeaders(host.url), [
      { provider: 'deepseek', model: 'deepseek-chat' },
      { provider: 'deepseek', model: 'switched-model', reasoningEffort: 'medium' },
    ])
  } finally {
    await host.close()
  }
})

test('3) 重开 host 后恢复切换过的模型与推理力度', async () => {
  const { cwd, home } = await makeDirs()
  const first = recordingProvider()
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: first.factory })
  const sessionId = host.sessionId
  try {
    await chat(host.url, sessionId, '先跑一轮')
    const switched = await selectModel(host.url, sessionId, {
      provider: 'deepseek',
      model: 'resume-model',
      reasoningEffort: 'medium',
    })
    assert.equal(switched.status, 200)
    const meta = await sessionMeta(home, sessionId)
    assert.equal(meta.provider, 'deepseek')
    assert.equal(meta.model, 'resume-model')
    assert.equal(meta.reasoningEffort, 'medium')
  } finally {
    await host.close()
  }

  const second = recordingProvider()
  const reopened = await startWebHost({ port: 0, cwd, home, llmFactory: second.factory })
  try {
    // 恢复会话：把服务端当前会话切回那个已有的会话。
    const opened = await fetch(`${reopened.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })
    assert.equal(opened.status, 200)
    assert.deepEqual(await opened.json(), { sessionId })

    const session = await (await fetch(`${reopened.url}/api/session`)).json() as {
      selection?: Record<string, unknown>
    }
    assert.deepEqual(session.selection, {
      provider: 'deepseek',
      model: 'resume-model',
      reasoningEffort: 'medium',
    })

    await chat(reopened.url, sessionId, '恢复后再跑一轮')
    assert.deepEqual(second.calls.at(-1), { provider: 'deepseek', model: 'resume-model' })
    const headers = await requestHeaders(reopened.url)
    assert.deepEqual(headers.at(-1), {
      provider: 'deepseek',
      model: 'resume-model',
      reasoningEffort: 'medium',
    })
  } finally {
    await reopened.close()
  }
})

test('4) 节点级 provider/model 仍优先于会话级选择', async () => {
  const { cwd, home } = await makeDirs()
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'node-model.md'), [
    '---',
    'skeleton:',
    '  - id: plan',
    '    think: 先想一步。',
    '    provider: deepseek',
    '    model: node-model',
    '  - id: work',
    '    react: {}',
    '---',
    '节点模型优先。',
    '',
  ].join('\n'), 'utf8')

  const provider = recordingProvider()
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: provider.factory })
  try {
    const created = await fetch(`${host.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'node-model' }),
    })
    assert.equal(created.status, 200)
    const { sessionId } = await created.json() as { sessionId: string }

    const switched = await selectModel(host.url, sessionId, {
      provider: 'deepseek',
      model: 'session-model',
      reasoningEffort: 'low',
    })
    assert.equal(switched.status, 200)

    await chat(host.url, sessionId, '走两步')
    // think 节点用节点自己的模型，react 节点回到会话选择。
    assert.deepEqual(provider.calls, [
      { provider: 'deepseek', model: 'node-model' },
      { provider: 'deepseek', model: 'session-model' },
    ])
    assert.deepEqual(await requestHeaders(host.url), [
      { provider: 'deepseek', model: 'node-model', reasoningEffort: 'low' },
      { provider: 'deepseek', model: 'session-model', reasoningEffort: 'low' },
    ])
  } finally {
    await host.close()
  }
})

test('5) 非法切换被拒绝：缺字段 400、未知会话 404、选择保持不变', async () => {
  const { cwd, home } = await makeDirs()
  const provider = recordingProvider()
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: provider.factory })
  try {
    const missingProvider = await selectModel(host.url, host.sessionId, { model: 'x' })
    assert.equal(missingProvider.status, 400)
    assert.match(
      String((await missingProvider.json() as { error?: string }).error),
      /provider/,
    )
    const missingModel = await selectModel(host.url, host.sessionId, { provider: 'deepseek' })
    assert.equal(missingModel.status, 400)
    assert.match(String((await missingModel.json() as { error?: string }).error), /model/)
    const badEffort = await selectModel(host.url, host.sessionId, {
      provider: 'deepseek',
      model: 'x',
      reasoningEffort: '',
    })
    assert.equal(badEffort.status, 400)
    assert.match(
      String((await badEffort.json() as { error?: string }).error),
      /reasoningEffort/,
    )

    const unknown = await selectModel(host.url, 'missing-session', {
      provider: 'deepseek',
      model: 'x',
    })
    assert.equal(unknown.status, 404)

    // 被拒绝的请求没有改掉当前选择。
    const session = await (await fetch(`${host.url}/api/session`)).json() as {
      selection?: Record<string, unknown>
    }
    assert.deepEqual(session.selection, { provider: 'deepseek', model: 'deepseek-chat' })
  } finally {
    await host.close()
  }
})
