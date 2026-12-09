import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { makeDistFixture } from './dist-fixture.ts'

// `packages/client-ui` is excluded from the root tsconfig include list, so the budget
// runtime is loaded through a non-literal specifier and typed locally. A static import
// would pull the excluded client-ui sources into `tsc --noEmit`.
const harnessRuntimeSpecifier: string = '@new-harness/client-ui-core/harness-runtime'

// harness-runtime resolves API paths against the browser location; the runtime test
// installs a fetch shim that resolves the same relative paths against the real web host.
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
  readSessionBudget(signal?: AbortSignal): Promise<SessionBudgetView>
  writeSessionBudget(budget: SessionBudgetStatus | null): Promise<SessionBudgetView>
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

test('readSessionBudget/writeSessionBudget round-trip through the real web host', { timeout: 180_000 }, async () => {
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

    const { readSessionBudget, writeSessionBudget } = (await import(harnessRuntimeSpecifier)) as HarnessRuntimeModule

    const initial = await readSessionBudget()
    assert.equal(initial.budget, undefined)
    const rawInitial = (await (await originalFetch(new URL('/api/session', activeHost.webUrl))).json()) as { budget?: unknown }
    assert.equal(rawInitial.budget, undefined)

    const written = await writeSessionBudget({ maxTotalTokens: 5000, maxInputTokens: 4000 })
    assert.deepEqual(written.budget, { maxTotalTokens: 5000, maxInputTokens: 4000 })
    assert.deepEqual(written.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })

    const rawAfterWrite = (await (await originalFetch(new URL('/api/session', activeHost.webUrl))).json()) as {
      budget?: unknown
      usage?: unknown
    }
    assert.deepEqual(rawAfterWrite.budget, { maxTotalTokens: 5000, maxInputTokens: 4000 })
    assert.deepEqual(rawAfterWrite.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })

    const cleared = await writeSessionBudget(null)
    assert.equal(cleared.budget, undefined)
    const rawAfterClear = (await (await originalFetch(new URL('/api/session', activeHost.webUrl))).json()) as { budget?: unknown }
    assert.equal(rawAfterClear.budget, undefined)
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

    await assert.rejects(
      writeSessionBudget({ maxTotalTokens: 0 }),
      /budget\.maxTotalTokens must be a positive integer/,
    )
    await assert.rejects(
      writeSessionBudget({ maxInputTokens: 3 }),
      /budget\.maxTotalTokens is required/,
    )
    await assert.rejects(
      writeSessionBudget({ maxTotalTokens: 10, surprise: 1 } as SessionBudgetStatus),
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
