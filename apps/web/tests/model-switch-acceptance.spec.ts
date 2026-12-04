import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWebHost } from '@new-harness/web'
import type { WebHost } from '@new-harness/web'
import type { ChatRequest, ProviderFactory, StreamEvent } from '@new-harness/llm'

async function makeDist(root: string): Promise<string> {
  const dist = join(root, 'dist')
  await mkdir(dist, { recursive: true })
  await writeFile(join(dist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>')
  return dist
}

async function postJson<T>(host: WebHost, path: string, body: unknown): Promise<T> {
  const response = await fetch(new URL(path, host.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) assert.fail(`POST ${path} -> ${response.status}: ${await response.text()}`)
  return await response.json() as T
}

async function getJson<T>(host: WebHost, path: string, headers?: Record<string, string>): Promise<T> {
  const response = await fetch(new URL(path, host.url), { headers })
  if (!response.ok) assert.fail(`GET ${path} -> ${response.status}: ${await response.text()}`)
  return await response.json() as T
}

async function postChat(host: WebHost, message: string): Promise<Response> {
  const response = await fetch(new URL('/api/chat', host.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message }),
  })
  return response
}

function restoreDist(previous: string | undefined): void {
  if (previous === undefined) delete process.env.HARNESS_DIST
  else process.env.HARNESS_DIST = previous
}

interface RequestHeader {
  provider?: string
  model?: string
  reasoningEffort?: string
}

async function readRequestHeaders(home: string, sessionId: string): Promise<RequestHeader[]> {
  const file = join(home, 'sessions', `${sessionId}.jsonl`)
  const lines = (await readFile(file, 'utf8')).split('\n').filter((line) => line.trim().length > 0)
  const events = lines.slice(1).map((line) => JSON.parse(line) as { type: string; data: RequestHeader })
  return events.filter((event) => event.type === 'request/header').map((event) => event.data)
}

test('web: a preset node keeps its pinned provider/model over the session selection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-web-pin-'))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  const previousDist = process.env.HARNESS_DIST
  let host: WebHost | undefined
  try {
    await mkdir(join(home, 'presets'), { recursive: true })
    await mkdir(cwd, { recursive: true })
    await writeFile(join(home, 'presets', 'pin.md'), [
      '---',
      'skeleton:',
      '  - id: pinned',
      '    react: {}',
      '    provider: alpha',
      '    model: pinned-model',
      '---',
      'Pinned mode.',
      '',
    ].join('\n'))
    process.env.HARNESS_DIST = await makeDist(root)

    const requests: ChatRequest[] = []
    const llmFactory: ProviderFactory = () => ({
      async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
        requests.push(request)
        yield { type: 'text-delta', text: 'pinned reply' }
        yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } }
      },
    })

    host = await startWebHost({ cwd, home, port: 0, route: { provider: 'alpha', model: 'base-model' }, llmFactory })
    const created = await postJson<{ sessionId: string }>(host, '/api/session', { preset: 'pin' })
    assert.ok(created.sessionId.length > 0)

    const switched = await postJson<{ selection: { provider: string; model: string } }>(host, '/api/session/model', {
      provider: 'beta',
      model: 'beta-model',
    })
    assert.deepEqual(switched.selection, { provider: 'beta', model: 'beta-model' })

    const chat = await postChat(host, 'hello pinned node')
    assert.equal(chat.status, 200)
    await chat.text()

    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0].route, { provider: 'alpha', model: 'pinned-model' })

    const models = await getJson<{ selection: { provider: string; model: string } }>(host, '/api/models')
    assert.deepEqual(models.selection, { provider: 'beta', model: 'beta-model' })

    await host.close()
    host = undefined
    const headers = await readRequestHeaders(home, created.sessionId)
    assert.equal(headers.length, 1)
    assert.equal(headers[0].provider, 'alpha')
    assert.equal(headers[0].model, 'pinned-model')
  } finally {
    if (host) await host.close()
    restoreDist(previousDist)
    await rm(root, { recursive: true, force: true })
  }
})

test('web: switching during an in-flight stream affects the next request only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-web-inflight-'))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  const previousDist = process.env.HARNESS_DIST
  let host: WebHost | undefined
  try {
    await mkdir(home, { recursive: true })
    await mkdir(cwd, { recursive: true })
    process.env.HARNESS_DIST = await makeDist(root)

    const requests: ChatRequest[] = []
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })

    const llmFactory: ProviderFactory = () => ({
      async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
        requests.push(request)
        if (requests.length === 1) {
          yield { type: 'text-delta', text: 'first delta' }
          markStarted()
          await gate
        }
        yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } }
      },
    })

    host = await startWebHost({ cwd, home, port: 0, llmFactory })
    const firstChat = postChat(host, 'first turn').then(async (response) => {
      if (!response.ok) assert.fail(`first chat -> ${response.status}: ${await response.text()}`)
      return await response.text()
    })

    await started
    const switched = await postJson<{ selection: { provider: string; model: string } }>(host, '/api/session/model', {
      provider: 'deepseek',
      model: 'next-model',
    })
    assert.deepEqual(switched.selection, { provider: 'deepseek', model: 'next-model' })
    release()
    await firstChat

    const second = await postChat(host, 'second turn')
    assert.equal(second.status, 200)
    await second.text()

    assert.equal(requests.length, 2)
    assert.deepEqual(requests[0].route, { provider: 'deepseek', model: 'deepseek-chat' })
    assert.deepEqual(requests[1].route, { provider: 'deepseek', model: 'next-model' })

    const sessionId = host.sessionId
    await host.close()
    host = undefined
    const headers = await readRequestHeaders(home, sessionId)
    assert.deepEqual(headers.map((header) => header.model), ['deepseek-chat', 'next-model'])
  } finally {
    if (host) await host.close()
    restoreDist(previousDist)
    await rm(root, { recursive: true, force: true })
  }
})

test('web: the switched selection survives a host restart and drives the restored request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-web-restore-'))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  const previousDist = process.env.HARNESS_DIST
  let host: WebHost | undefined
  try {
    await mkdir(home, { recursive: true })
    await mkdir(cwd, { recursive: true })
    process.env.HARNESS_DIST = await makeDist(root)

    const requests: ChatRequest[] = []
    const llmFactory: ProviderFactory = () => ({
      async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
        requests.push(request)
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } }
      },
    })

    host = await startWebHost({ cwd, home, port: 0, llmFactory })
    const sessionId = host.sessionId
    await postJson(host, '/api/session/model', {
      provider: 'deepseek',
      model: 'next-model',
      reasoningEffort: 'high',
    })
    const before = await getJson<{ selection: { provider: string; model: string; reasoningEffort?: string } }>(host, '/api/session')
    assert.equal(before.selection.provider, 'deepseek')
    assert.equal(before.selection.model, 'next-model')
    assert.equal(before.selection.reasoningEffort, 'high')
    await host.close()
    host = undefined

    host = await startWebHost({ cwd, home, port: 0, llmFactory })
    const resumed = await postJson<{ sessionId: string }>(host, '/api/session', { sessionId })
    assert.equal(resumed.sessionId, sessionId)

    const restored = await getJson<{ selection: { provider: string; model: string; reasoningEffort?: string } }>(host, '/api/session')
    assert.equal(restored.selection.provider, 'deepseek')
    assert.equal(restored.selection.model, 'next-model')
    assert.equal(restored.selection.reasoningEffort, 'high')

    const chat = await postChat(host, 'after restore')
    assert.equal(chat.status, 200)
    await chat.text()
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0].route, { provider: 'deepseek', model: 'next-model' })
    assert.equal(requests[0].reasoningEffort, 'high')

    await host.close()
    host = undefined
    const headers = await readRequestHeaders(home, sessionId)
    assert.equal(headers.length, 1)
    assert.equal(headers[0].provider, 'deepseek')
    assert.equal(headers[0].model, 'next-model')
    assert.equal(headers[0].reasoningEffort, 'high')
  } finally {
    if (host) await host.close()
    restoreDist(previousDist)
    await rm(root, { recursive: true, force: true })
  }
})

test('web: model switch rejects malformed bodies and unknown sessions are 404', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-web-validation-'))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  const previousDist = process.env.HARNESS_DIST
  let host: WebHost | undefined
  try {
    await mkdir(home, { recursive: true })
    await mkdir(cwd, { recursive: true })
    process.env.HARNESS_DIST = await makeDist(root)

    const llmFactory: ProviderFactory = () => ({
      async *stream(): AsyncGenerator<StreamEvent> {
        yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } }
      },
    })
    host = await startWebHost({ cwd, home, port: 0, llmFactory })

    const missingModel = await fetch(new URL('/api/session/model', host.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'deepseek' }),
    })
    assert.equal(missingModel.status, 400)

    const emptyEffort = await fetch(new URL('/api/session/model', host.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: '' }),
    })
    assert.equal(emptyEffort.status, 400)

    const unknownSession = await fetch(new URL('/api/session', host.url), {
      headers: { 'x-session-id': 'session-that-does-not-exist' },
    })
    assert.equal(unknownSession.status, 404)
    assert.deepEqual(await unknownSession.json(), { error: 'session not open' })

    await postJson(host, '/api/session/model', {
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'low',
    })
    const chat = await postChat(host, 'flush header')
    assert.equal(chat.status, 200)
    await chat.text()

    const sessions = await getJson<unknown>(host, '/api/sessions')
    const rows = Array.isArray(sessions) ? sessions : (sessions as { sessions: Array<Record<string, unknown>> }).sessions
    assert.ok(Array.isArray(rows) && rows.length > 0, 'expected at least one saved session row')
    const row = rows.find((entry) => entry.id === host!.sessionId) ?? rows[0]
    assert.equal(row.provider, 'deepseek')
    assert.equal(row.model, 'deepseek-reasoner')
    assert.equal(row.reasoningEffort, 'low')

    const models = await getJson<Record<string, unknown>>(host, '/api/models')
    for (const key of ['default', 'primaryRoutes', 'selection', 'providers']) {
      assert.ok(key in models, `GET /api/models should carry ${key}`)
    }
  } finally {
    if (host) await host.close()
    restoreDist(previousDist)
    await rm(root, { recursive: true, force: true })
  }
})
