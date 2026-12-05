import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { makeDistFixture } from './dist-fixture.ts'

// @new-harness/client-ui is excluded from the root tsconfig include list, so the budget
// modules are loaded through non-literal specifiers and typed locally. Importing them
// statically would pull the excluded client-ui sources into `tsc --noEmit`.
const budgetViewSpecifier: string = '@new-harness/client-ui-settings/budget-view'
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

interface BudgetDraft {
  total: string
  input: string
  output: string
}

interface BudgetDraftResult {
  budget?: SessionBudgetStatus
  field?: 'total' | 'input' | 'output'
  error?: string
}

interface BudgetState {
  view: SessionBudgetView | null
  loading: boolean
  busy: boolean
  error?: string
}

type BudgetAction =
  | { type: 'loading' }
  | { type: 'loaded'; view: SessionBudgetView }
  | { type: 'saving' }
  | { type: 'saved'; view: SessionBudgetView }
  | { type: 'failed'; error: string }

interface BudgetSummary {
  hasBudget: boolean
  maxTotal?: number
  maxInput?: number
  maxOutput?: number
  usedInput: number
  usedOutput: number
  usedTotal: number
  remaining?: number
  overLimit: boolean
  overReasons: readonly string[]
}

interface BudgetViewModule {
  summarizeBudget(view: SessionBudgetView | null): BudgetSummary
  budgetReducer(state: BudgetState, action: BudgetAction): BudgetState
  parseBudgetDraft(draft: BudgetDraft): BudgetDraftResult
  draftFromView(view: SessionBudgetView | null): BudgetDraft
  INITIAL_BUDGET_STATE: BudgetState
}

interface HarnessRuntimeModule {
  readSessionBudget(signal?: AbortSignal): Promise<SessionBudgetView>
  writeSessionBudget(budget: SessionBudgetStatus | null): Promise<SessionBudgetView>
}

const {
  summarizeBudget,
  budgetReducer,
  parseBudgetDraft,
  draftFromView,
  INITIAL_BUDGET_STATE,
} = (await import(budgetViewSpecifier)) as BudgetViewModule

function viewOf(budget: SessionBudgetStatus | undefined, usage: BudgetUsage): SessionBudgetView {
  return { budget, usage }
}

test('summarizeBudget reports a plain empty state without a budget', () => {
  assert.deepEqual(summarizeBudget(null), {
    hasBudget: false,
    usedInput: 0,
    usedOutput: 0,
    usedTotal: 0,
    overLimit: false,
    overReasons: [],
  })

  const usageOnly = summarizeBudget(viewOf(undefined, { inputTokens: 12, outputTokens: 8, totalTokens: 20 }))
  assert.equal(usageOnly.hasBudget, false)
  assert.equal(usageOnly.usedInput, 12)
  assert.equal(usageOnly.usedOutput, 8)
  assert.equal(usageOnly.usedTotal, 20)
  assert.equal(usageOnly.remaining, undefined)
  assert.equal(usageOnly.overLimit, false)

  assert.deepEqual(INITIAL_BUDGET_STATE, { view: null, loading: true, busy: false })
  assert.deepEqual(draftFromView(null), { total: '', input: '', output: '' })
})

test('summarizeBudget derives totals, remaining and over-limit reasons from a configured budget', () => {
  const under = summarizeBudget(viewOf(
    { maxTotalTokens: 100 },
    { inputTokens: 30, outputTokens: 20, totalTokens: 50 },
  ))
  assert.deepEqual(under, {
    hasBudget: true,
    maxTotal: 100,
    usedInput: 30,
    usedOutput: 20,
    usedTotal: 50,
    remaining: 50,
    overLimit: false,
    overReasons: [],
  })

  const over = summarizeBudget(viewOf(
    { maxTotalTokens: 100, maxInputTokens: 70, maxOutputTokens: 40 },
    { inputTokens: 80, outputTokens: 30, totalTokens: 110 },
  ))
  assert.equal(over.maxTotal, 100)
  assert.equal(over.maxInput, 70)
  assert.equal(over.maxOutput, 40)
  assert.equal(over.usedInput, 80)
  assert.equal(over.usedOutput, 30)
  assert.equal(over.usedTotal, 110)
  assert.equal(over.remaining, -10)
  assert.equal(over.overLimit, true)
  assert.deepEqual(over.overReasons, ['total 110/100', 'input 80/70'])

  const outputOnly = summarizeBudget(viewOf(
    { maxTotalTokens: 100, maxOutputTokens: 10 },
    { inputTokens: 0, outputTokens: 20, totalTokens: 20 },
  ))
  assert.equal(outputOnly.overLimit, true)
  assert.deepEqual(outputOnly.overReasons, ['output 20/10'])

  const exactlyAtLimit = summarizeBudget(viewOf(
    { maxTotalTokens: 100 },
    { inputTokens: 60, outputTokens: 40, totalTokens: 100 },
  ))
  assert.equal(exactlyAtLimit.overLimit, false, 'only strictly exceeding the limit is over budget')
  assert.equal(exactlyAtLimit.remaining, 0)
})

test('parseBudgetDraft rejects missing and non-positive values and omits blank side limits', () => {
  for (const total of ['', '0', '-3', '1.5', 'abc']) {
    const result = parseBudgetDraft({ total, input: '', output: '' })
    assert.equal(result.field, 'total', `total ${JSON.stringify(total)} must fail on the total field`)
    assert.equal(typeof result.error, 'string')
    assert.equal(result.budget, undefined)
  }

  const badInput = parseBudgetDraft({ total: '10', input: '0', output: '' })
  assert.equal(badInput.field, 'input')
  assert.match(badInput.error ?? '', /maxInputTokens/)

  const badOutput = parseBudgetDraft({ total: '10', input: '5', output: '-1' })
  assert.equal(badOutput.field, 'output')
  assert.match(badOutput.error ?? '', /maxOutputTokens/)

  assert.deepEqual(parseBudgetDraft({ total: '10', input: '', output: '' }), {
    budget: { maxTotalTokens: 10 },
  })
  assert.deepEqual(parseBudgetDraft({ total: ' 10 ', input: '5', output: '6' }), {
    budget: { maxTotalTokens: 10, maxInputTokens: 5, maxOutputTokens: 6 },
  })
  assert.deepEqual(parseBudgetDraft({ total: '10', input: '', output: '6' }), {
    budget: { maxTotalTokens: 10, maxOutputTokens: 6 },
  })
  assert.deepEqual(draftFromView(viewOf({ maxTotalTokens: 100, maxInputTokens: 70, maxOutputTokens: 40 }, {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  })), { total: '100', input: '70', output: '40' })
})

test('budgetReducer keeps the old view while loading or failed and replaces it on save', () => {
  const oldView = viewOf({ maxTotalTokens: 100 }, { inputTokens: 30, outputTokens: 20, totalTokens: 50 })
  const newView = viewOf({ maxTotalTokens: 200 }, { inputTokens: 5, outputTokens: 5, totalTokens: 10 })
  const state: BudgetState = { view: oldView, loading: false, busy: false, error: 'stale' }

  const loading = budgetReducer(state, { type: 'loading' })
  assert.equal(loading.view, oldView, 'loading keeps the old view')
  assert.equal(loading.loading, true)
  assert.equal(loading.busy, false)
  assert.equal(loading.error, undefined)

  const saving = budgetReducer(state, { type: 'saving' })
  assert.equal(saving.view, oldView)
  assert.equal(saving.busy, true)

  const failed = budgetReducer(state, { type: 'failed', error: 'request failed' })
  assert.equal(failed.view, oldView, 'failed keeps the last successful view')
  assert.equal(failed.error, 'request failed')
  assert.equal(failed.busy, false)
  assert.equal(failed.loading, false)

  const saved = budgetReducer(state, { type: 'saved', view: newView })
  assert.equal(saved.view, newView, 'saved replaces the view')
  assert.equal(saved.error, undefined)
  assert.equal(saved.busy, false)

  const loaded = budgetReducer(INITIAL_BUDGET_STATE, { type: 'loaded', view: newView })
  assert.equal(loaded.view, newView)
  assert.equal(loaded.loading, false)
})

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
