import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { makeDistFixture } from './dist-fixture.ts'

// 浏览器包由 Studio 编译，这里动态导入，避免把浏览器源码带入根仓类型检查。
const harnessRuntimeSpecifier: string = '@new-harness/client-ui-core/harness-runtime'

// 让测试中的相对请求按浏览器语义发往真实 Web 服务。
;(globalThis as unknown as Record<string, unknown>).location = new URL('http://127.0.0.1/')

interface SessionBudgetStatus {
  maxTotalTokens?: number
  maxInputTokens?: number
  maxOutputTokens?: number
}

interface BudgetUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

interface SessionBudgetView {
  budget?: SessionBudgetStatus
  usage?: BudgetUsage
}

interface HarnessRuntimeModule {
  readSessionBudget(sessionId: string, signal?: AbortSignal): Promise<SessionBudgetView>
  writeSessionBudget(sessionId: string, budget: SessionBudgetStatus | null): Promise<SessionBudgetView>
  readUsage(sessionId: string, signal?: AbortSignal): Promise<{ sessionId: string }>
}

async function startBudgetHost(root: string): Promise<{
  home: string
  webUrl: string
  close: () => Promise<void>
}> {
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'cwd')
  await mkdir(home)
  await mkdir(cwd)
  const { startWebHost } = await import('@new-harness/web')
  const web = await startWebHost({ port: 0, home, cwd })
  return { home, webUrl: web.url, close: () => web.close() }
}

test('预算和用量指定已打开会话，不跟随宿主切换目标', { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v8-budget-runtime-'))
  const dist = await makeDistFixture()
  const oldDist = process.env.HARNESS_DIST
  const originalFetch = globalThis.fetch
  process.env.HARNESS_DIST = dist
  let host: Awaited<ReturnType<typeof startBudgetHost>> | undefined
  try {
    host = await startBudgetHost(root)
    const activeHost = host
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const target = typeof input === 'string' && input.startsWith('/') ? new URL(input, activeHost.webUrl).toString() : input
      return originalFetch(target, init)
    }) as typeof fetch

    const { readSessionBudget, writeSessionBudget, readUsage } = (await import(harnessRuntimeSpecifier)) as HarnessRuntimeModule
    const { sessionId } = await (await fetch('/api/session')).json() as { sessionId: string }
    const other = await (await fetch('/api/session', { method: 'POST' })).json() as { sessionId: string }
    assert.notEqual(sessionId, other.sessionId)
    assert.equal((await readSessionBudget(sessionId)).budget, undefined)
    assert.equal((await readUsage(sessionId)).sessionId, sessionId)
    assert.equal((await readUsage(other.sessionId)).sessionId, other.sessionId)
    await assert.rejects(readUsage('not-open'), { status: 404 })
    await assert.rejects(readSessionBudget('not-open'), { status: 404 })
    await assert.rejects(writeSessionBudget('not-open', { maxTotalTokens: 17 }), { status: 404 })

    const written = await writeSessionBudget(sessionId, { maxTotalTokens: 5000, maxInputTokens: 4000 })
    assert.deepEqual(written.budget, { maxTotalTokens: 5000, maxInputTokens: 4000 })
    assert.deepEqual(written.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })

    assert.deepEqual(await readSessionBudget(sessionId), written)
    const current = await (await fetch('/api/session')).json() as { sessionId: string; budget?: unknown }
    assert.equal(current.sessionId, other.sessionId)
    assert.equal(current.budget, undefined)
    const cleared = await writeSessionBudget(sessionId, null)
    assert.equal(cleared.budget, undefined)
    assert.equal((await readSessionBudget(sessionId)).budget, undefined)
  } finally {
    globalThis.fetch = originalFetch
    if (host) await host.close()
    if (oldDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = oldDist
    await rm(dist, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('writeSessionBudget surfaces the server 400 message and leaves the budget unchanged', { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v8-budget-error-'))
  const dist = await makeDistFixture()
  const oldDist = process.env.HARNESS_DIST
  const originalFetch = globalThis.fetch
  process.env.HARNESS_DIST = dist
  let host: Awaited<ReturnType<typeof startBudgetHost>> | undefined
  try {
    host = await startBudgetHost(root)
    const activeHost = host
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const target = typeof input === 'string' && input.startsWith('/') ? new URL(input, activeHost.webUrl).toString() : input
      return originalFetch(target, init)
    }) as typeof fetch

    const { writeSessionBudget } = (await import(harnessRuntimeSpecifier)) as HarnessRuntimeModule
    const { sessionId } = await (await fetch('/api/session')).json() as { sessionId: string }

    await assert.rejects(
      writeSessionBudget(sessionId, { maxTotalTokens: 0 }),
      /budget\.maxTotalTokens must be a positive integer/,
    )
    await assert.rejects(
      writeSessionBudget(sessionId, { maxInputTokens: 3 }),
      /budget\.maxTotalTokens is required/,
    )
    await assert.rejects(
      writeSessionBudget(sessionId, { maxTotalTokens: 10, surprise: 1 } as SessionBudgetStatus),
      /budget has unknown field "surprise"/,
    )

    const raw = (await (await originalFetch(new URL('/api/session', activeHost.webUrl))).json()) as { budget?: unknown }
    assert.equal(raw.budget, undefined, 'a rejected write must not persist a budget')
  } finally {
    globalThis.fetch = originalFetch
    if (host) await host.close()
    if (oldDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = oldDist
    await rm(dist, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})
