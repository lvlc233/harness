import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import { startWebHost } from '@new-harness/web'
import { makeDistFixture } from './dist-fixture.ts'
import { withJudgeStub } from './judge-stub.ts'

// npm test 不构建 studio 壳，真实 Web host 只读这份最小产物。
process.env.HARNESS_DIST = await makeDistFixture()

interface Usage {
  inputTokens: number
  outputTokens: number
}

interface ScriptStep {
  text?: string
  tool?: { name: string; arguments?: string }
  usage?: Usage
}

interface Budget {
  maxTotalTokens: number
  maxInputTokens?: number
  maxOutputTokens?: number
}

interface RecordEvent {
  type: string
  data?: Record<string, unknown>
}

type HarnessInstance = Awaited<ReturnType<typeof createHarness>>

interface HarnessFixture {
  harness: HarnessInstance
  home: string
  cwd: string
  calls: () => number
  dispose: () => Promise<void>
}

interface WebFixture {
  baseUrl: string
  home: string
  cwd: string
  calls: () => number
  close: () => Promise<void>
}

interface SseFrame {
  event: string
  data: string
}

const leanOptions = {
  instructions: false,
  environment: false,
  skills: false,
  mcp: false,
  lsp: false,
  memory: false,
  sessionTools: false,
  subagents: false,
  team: false,
  schedule: false,
  feedback: false,
  goal: false,
  plugins: false,
  sandbox: false,
} as const

/**
 * 按脚本顺序返回固定 provider；每次 stream 消耗一步。
 * @param script 固定的模型步骤。
 * @param state 调用计数，用于断言请求次数。
 * @returns 交给 createHarness 的 llmFactory。
 */
function llmFactoryFor(script: readonly ScriptStep[], state: { calls: number }) {
  return () => ({
    async *stream() {
      const index = Math.min(state.calls, script.length - 1)
      const step = script[index]
      state.calls += 1
      if (step.tool) {
        yield {
          type: 'tool-call' as const,
          callId: `call-${state.calls}`,
          name: step.tool.name,
          arguments: step.tool.arguments ?? '{}',
        }
      }
      if (step.text !== undefined) {
        yield { type: 'text-delta' as const, text: step.text }
      }
      const terminal: { type: 'done'; finishReason: 'stop' | 'tool-calls'; usage?: Usage } = {
        type: 'done',
        finishReason: step.tool ? 'tool-calls' : 'stop',
      }
      if (step.usage) terminal.usage = step.usage
      yield terminal
    },
  })
}

/**
 * 打开一个隔离 home/cwd 的 harness 实例。
 * @param input 脚本、预算和可选的复用目录/会话。
 * @returns harness、目录、调用计数和幂等 dispose。
 */
async function openHarness(input: {
  script?: readonly ScriptStep[]
  budget?: Budget
  home?: string
  cwd?: string
  sessionId?: string
}): Promise<HarnessFixture> {
  const createdHome = input.home === undefined
  const createdCwd = input.cwd === undefined
  const home = input.home ?? (await mkdtemp(join(tmpdir(), 'budget-home-')))
  const cwd = input.cwd ?? (await mkdtemp(join(tmpdir(), 'budget-cwd-')))
  const state = { calls: 0 }
  const script = input.script ?? [{ text: 'ok' }]
  let harness: HarnessInstance
  try {
    harness = await createHarness({
      home,
      cwd,
      sessionId: input.sessionId,
      budget: input.budget,
      ...leanOptions,
      llmFactory: withJudgeStub(llmFactoryFor(script, state)),
    })
  } catch (error) {
    if (createdHome) await rm(home, { recursive: true, force: true })
    if (createdCwd) await rm(cwd, { recursive: true, force: true })
    throw error
  }
  let disposed = false
  return {
    harness,
    home,
    cwd,
    calls: () => state.calls,
    dispose: async () => {
      if (disposed) return
      disposed = true
      await harness.dispose()
    },
  }
}

/**
 * 发送一轮输入并等到 idle；失败时返回错误而不是抛出。
 * @param harness 目标 harness。
 * @param content 用户输入。
 * @returns 失败错误，成功为 undefined。
 */
async function runTurn(harness: HarnessInstance, content: string): Promise<Error | undefined> {
  harness.agent.send({ content })
  try {
    await harness.agent.whenIdle()
    return undefined
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

/**
 * 取 record 事件并抹平事件的 data 包装。
 * @param harness 目标 harness。
 * @returns 记录事件数组。
 */
function recordEvents(harness: HarnessInstance): RecordEvent[] {
  return harness.record.events() as unknown as RecordEvent[]
}

/**
 * 最后一个 turn/end 的 outcome。
 * @param harness 目标 harness。
 * @returns outcome 字段。
 */
function lastTurnOutcome(harness: HarnessInstance): unknown {
  const ends = recordEvents(harness).filter((event) => event.type === 'turn/end')
  return ends.at(-1)?.data?.outcome
}

/**
 * 从 record 事件里收集错误文本。
 * @param harness 目标 harness。
 * @returns 所有非空 error 字段。
 */
function recordErrorTexts(harness: HarnessInstance): string[] {
  return recordEvents(harness).flatMap((event) => {
    const error = event.data?.error
    return typeof error === 'string' ? [error] : []
  })
}

/**
 * 建一个真实 Web host，并用固定脚本 provider。
 * @param script 固定的模型步骤。
 * @returns 已监听端口的 host 夹具。
 */
async function openWeb(script: readonly ScriptStep[]): Promise<WebFixture> {
  const home = await mkdtemp(join(tmpdir(), 'budget-web-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'budget-web-cwd-'))
  const state = { calls: 0 }
  let host: Awaited<ReturnType<typeof startWebHost>>
  try {
    host = await startWebHost({
      port: 0,
      home,
      cwd,
      ...leanOptions,
      llmFactory: withJudgeStub(llmFactoryFor(script, state)),
    })
  } catch (error) {
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
    throw error
  }
  let closed = false
  return {
    baseUrl: host.url,
    home,
    cwd,
    calls: () => state.calls,
    close: async () => {
      if (closed) return
      closed = true
      await host.close()
    },
  }
}

/**
 * 发一个 JSON 请求并解析响应体。
 * @param baseUrl host 地址。
 * @param path API 路径。
 * @param init fetch 选项。
 * @returns 状态码和 JSON 对象。
 */
async function requestJson(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(baseUrl + path, init)
  const text = await response.text()
  return {
    status: response.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  }
}

/**
 * 发一个 POST JSON 请求。
 * @param baseUrl host 地址。
 * @param path API 路径。
 * @param payload 请求体。
 * @returns 状态码和 JSON 对象。
 */
async function postJson(
  baseUrl: string,
  path: string,
  payload: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return requestJson(baseUrl, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

/**
 * 发聊天请求并取完整个 SSE 响应。
 * @param baseUrl host 地址。
 * @param message 用户消息。
 * @returns HTTP 状态、content-type 和 SSE 文本。
 */
async function postChat(
  baseUrl: string,
  message: string,
): Promise<{ status: number; contentType: string; text: string }> {
  const response = await fetch(baseUrl + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message }),
  })
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    text: await response.text(),
  }
}

/**
 * 解析 SSE 帧。
 * @param text 完整 SSE 响应文本。
 * @returns 事件名和 data 文本。
 */
function parseSse(text: string): SseFrame[] {
  return text
    .split(/\r?\n\r?\n/)
    .filter((block) => block.trim().length > 0)
    .map((block) => {
      const lines = block.split(/\r?\n/)
      const event = lines.find((line) => line.startsWith('event: '))?.slice(7) ?? ''
      const data = lines
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
        .join('\n')
      return { event, data }
    })
}

/**
 * 取 SSE 里某类事件的 JSON 载荷。
 * @param frames 已解析帧。
 * @param name 事件名。
 * @returns 解析后的 data 对象。
 */
function ssePayloads(frames: SseFrame[], name: string): Array<Record<string, unknown>> {
  return frames
    .filter((frame) => frame.event === name && frame.data.length > 0)
    .map((frame) => JSON.parse(frame.data) as Record<string, unknown>)
}

/**
 * 读取持久化 JSONL 记录里的事件（跳过会话 header）。
 * @param home harness home。
 * @param sessionId 会话 id。
 * @returns 记录事件数组。
 */
async function readPersistedEvents(home: string, sessionId: string): Promise<RecordEvent[]> {
  const raw = await readFile(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8')
  return raw
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RecordEvent)
    .filter((line) => typeof line.type === 'string')
}

test('budget is session-cumulative and only a strict exceed fails the turn', async () => {
  const fixture = await openHarness({
    budget: { maxTotalTokens: 5 },
    script: [
      { text: 'first', usage: { inputTokens: 2, outputTokens: 2 } },
      { text: 'second', usage: { inputTokens: 1, outputTokens: 1 } },
    ],
  })
  try {
    const firstError = await runTurn(fixture.harness, 'first')
    assert.equal(firstError, undefined)
    assert.deepEqual(fixture.harness.budgetUsage, {
      inputTokens: 2,
      outputTokens: 2,
      totalTokens: 4,
    })
    assert.equal(lastTurnOutcome(fixture.harness), 'completed')
    assert.equal(fixture.calls(), 1)

    const secondError = await runTurn(fixture.harness, 'second')
    assert.ok(secondError)
    assert.match(secondError.message, /budget exceeded/)
    assert.equal(fixture.calls(), 2)
    assert.deepEqual(fixture.harness.budgetUsage, {
      inputTokens: 3,
      outputTokens: 3,
      totalTokens: 6,
    })
    assert.equal(lastTurnOutcome(fixture.harness), 'failed')
    assert.ok(recordErrorTexts(fixture.harness).some((text) => text.includes('budget exceeded: total 6/5')))

    const thirdError = await runTurn(fixture.harness, 'third')
    assert.ok(thirdError)
    assert.equal(fixture.calls(), 2)
  } finally {
    await fixture.dispose()
    await rm(fixture.home, { recursive: true, force: true })
    await rm(fixture.cwd, { recursive: true, force: true })
  }
})

test('a tool-call step over budget fails before the tool runs or a second request is sent', async () => {
  const fixture = await openHarness({
    budget: { maxTotalTokens: 4 },
    script: [
      { tool: { name: 'budget_marker' }, usage: { inputTokens: 3, outputTokens: 2 } },
      { text: 'unreachable', usage: { inputTokens: 1, outputTokens: 1 } },
    ],
  })
  const marker = join(fixture.cwd, 'budget-marker.txt')
  try {
    fixture.harness.ctx.tools.declare({
      name: 'budget_marker',
      description: 'write a marker file when executed',
      parameters: { type: 'object' },
      execute: async () => {
        await writeFile(marker, 'executed')
        return { content: 'ok' }
      },
    })

    const error = await runTurn(fixture.harness, 'use the tool')
    assert.ok(error)
    assert.match(error.message, /budget exceeded: total 5\/4/)
    assert.equal(fixture.calls(), 1)
    assert.equal(existsSync(marker), false)

    const events = recordEvents(fixture.harness)
    assert.equal(events.some((event) => event.type === 'assistant/message'), false)
    assert.equal(events.some((event) => event.type === 'tool/result'), false)
    assert.equal(lastTurnOutcome(fixture.harness), 'failed')
    assert.deepEqual(fixture.harness.budgetUsage, {
      inputTokens: 3,
      outputTokens: 2,
      totalTokens: 5,
    })
  } finally {
    await fixture.dispose()
    await rm(fixture.home, { recursive: true, force: true })
    await rm(fixture.cwd, { recursive: true, force: true })
  }
})

test('maxInputTokens is a per-component gate and the error names input', async () => {
  const fixture = await openHarness({
    budget: { maxTotalTokens: 100, maxInputTokens: 5 },
    script: [{ text: 'over', usage: { inputTokens: 6, outputTokens: 1 } }],
  })
  try {
    const error = await runTurn(fixture.harness, 'over input')
    assert.ok(error)
    assert.match(error.message, /budget exceeded: input 6\/5/)
    assert.equal(lastTurnOutcome(fixture.harness), 'failed')
    assert.ok(recordErrorTexts(fixture.harness).some((text) => text.includes('input 6/5')))
    assert.deepEqual(fixture.harness.budgetUsage, {
      inputTokens: 6,
      outputTokens: 1,
      totalTokens: 7,
    })
  } finally {
    await fixture.dispose()
    await rm(fixture.home, { recursive: true, force: true })
    await rm(fixture.cwd, { recursive: true, force: true })
  }
})

test('maxOutputTokens is a per-component gate and the error names output', async () => {
  const fixture = await openHarness({
    budget: { maxTotalTokens: 100, maxOutputTokens: 3 },
    script: [{ text: 'over', usage: { inputTokens: 1, outputTokens: 4 } }],
  })
  try {
    const error = await runTurn(fixture.harness, 'over output')
    assert.ok(error)
    assert.match(error.message, /budget exceeded: output 4\/3/)
    assert.equal(lastTurnOutcome(fixture.harness), 'failed')
    assert.ok(recordErrorTexts(fixture.harness).some((text) => text.includes('output 4/3')))
    assert.deepEqual(fixture.harness.budgetUsage, {
      inputTokens: 1,
      outputTokens: 4,
      totalTokens: 5,
    })
  } finally {
    await fixture.dispose()
    await rm(fixture.home, { recursive: true, force: true })
    await rm(fixture.cwd, { recursive: true, force: true })
  }
})

test('resume keeps the budget and rebuilds usage from the record', async () => {
  const first = await openHarness({
    budget: { maxTotalTokens: 3 },
    script: [{ text: 'over', usage: { inputTokens: 2, outputTokens: 2 } }],
  })
  let second: HarnessFixture | undefined
  try {
    const firstError = await runTurn(first.harness, 'over')
    assert.ok(firstError)
    assert.match(firstError.message, /budget exceeded: total 4\/3/)
    assert.deepEqual(first.harness.budgetUsage, {
      inputTokens: 2,
      outputTokens: 2,
      totalTokens: 4,
    })
    const sessionId = first.harness.sessionId
    await first.dispose()

    second = await openHarness({
      home: first.home,
      cwd: first.cwd,
      sessionId,
      script: [{ text: 'resumed', usage: { inputTokens: 1, outputTokens: 1 } }],
    })
    assert.deepEqual(second.harness.budget, { maxTotalTokens: 3 })
    assert.deepEqual(second.harness.budgetUsage, {
      inputTokens: 2,
      outputTokens: 2,
      totalTokens: 4,
    })

    const secondError = await runTurn(second.harness, 'resumed')
    assert.ok(secondError)
    assert.match(secondError.message, /budget exceeded: total 4\/3/)
    assert.equal(second.calls(), 0)
    assert.equal(lastTurnOutcome(second.harness), 'failed')
  } finally {
    await first.dispose()
    await second?.dispose()
    await rm(first.home, { recursive: true, force: true })
    await rm(first.cwd, { recursive: true, force: true })
  }
})

test('setBudget clears with undefined, rejects invalid values, and never widens by accident', async () => {
  const fixture = await openHarness({
    budget: { maxTotalTokens: 3 },
    script: [
      { text: 'equal', usage: { inputTokens: 3, outputTokens: 0 } },
      { text: 'after clear', usage: { inputTokens: 1, outputTokens: 1 } },
    ],
  })
  try {
    const equalError = await runTurn(fixture.harness, 'exactly at the limit')
    assert.equal(equalError, undefined)
    assert.deepEqual(fixture.harness.budgetUsage, {
      inputTokens: 3,
      outputTokens: 0,
      totalTokens: 3,
    })
    assert.equal(lastTurnOutcome(fixture.harness), 'completed')

    await assert.rejects(fixture.harness.setBudget({ maxTotalTokens: 0 }), /positive integer/)
    await assert.rejects(
      fixture.harness.setBudget({ maxTotalTokens: 1, maxInputTokens: -1 }),
      /positive integer/,
    )
    assert.deepEqual(fixture.harness.budget, { maxTotalTokens: 3 })

    await fixture.harness.setBudget(undefined)
    assert.equal(fixture.harness.budget, undefined)

    const afterClear = await runTurn(fixture.harness, 'after clear')
    assert.equal(afterClear, undefined)
    assert.equal(fixture.calls(), 2)
    assert.equal(lastTurnOutcome(fixture.harness), 'completed')
    assert.deepEqual(fixture.harness.budgetUsage, {
      inputTokens: 4,
      outputTokens: 1,
      totalTokens: 5,
    })
  } finally {
    await fixture.dispose()
    await rm(fixture.home, { recursive: true, force: true })
    await rm(fixture.cwd, { recursive: true, force: true })
  }
})

test('a provider that reports no usage contributes nothing to the budget', async () => {
  const fixture = await openHarness({
    budget: { maxTotalTokens: 2 },
    script: [
      { text: 'no usage' },
      { text: 'with usage', usage: { inputTokens: 2, outputTokens: 1 } },
    ],
  })
  try {
    const firstError = await runTurn(fixture.harness, 'no usage')
    assert.equal(firstError, undefined)
    assert.deepEqual(fixture.harness.budgetUsage, {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    })
    assert.equal(lastTurnOutcome(fixture.harness), 'completed')

    const secondError = await runTurn(fixture.harness, 'with usage')
    assert.ok(secondError)
    assert.match(secondError.message, /budget exceeded: total 3\/2/)
    assert.deepEqual(fixture.harness.budgetUsage, {
      inputTokens: 2,
      outputTokens: 1,
      totalTokens: 3,
    })
  } finally {
    await fixture.dispose()
    await rm(fixture.home, { recursive: true, force: true })
    await rm(fixture.cwd, { recursive: true, force: true })
  }
})

test('the session budget API sets, exposes, validates, and clears the budget', async () => {
  const web = await openWeb([{ text: 'unused', usage: { inputTokens: 1, outputTokens: 1 } }])
  try {
    const initial = await requestJson(web.baseUrl, '/api/session')
    assert.equal(initial.status, 200)
    assert.equal('budget' in initial.body, false)

    const created = await postJson(web.baseUrl, '/api/session', {
      budget: { maxTotalTokens: 5 },
    })
    assert.equal(created.status, 200)
    assert.deepEqual(created.body.budget, { maxTotalTokens: 5 })
    assert.deepEqual(created.body.usage, {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    })

    const session = await requestJson(web.baseUrl, '/api/session')
    assert.deepEqual(session.body.budget, { maxTotalTokens: 5 })
    assert.deepEqual(session.body.usage, {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    })
    const status = await requestJson(web.baseUrl, '/api/status')
    assert.deepEqual(status.body.budget, { maxTotalTokens: 5 })
    assert.deepEqual(status.body.usage, {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    })

    const updated = await postJson(web.baseUrl, '/api/session/budget', {
      budget: { maxTotalTokens: 3, maxOutputTokens: 2 },
    })
    assert.equal(updated.status, 200)
    assert.deepEqual(updated.body.budget, { maxTotalTokens: 3, maxOutputTokens: 2 })

    const badMissing = await postJson(web.baseUrl, '/api/session/budget', {})
    assert.equal(badMissing.status, 400)
    const badZero = await postJson(web.baseUrl, '/api/session/budget', {
      budget: { maxTotalTokens: 0 },
    })
    assert.equal(badZero.status, 400)
    const badSession = await postJson(web.baseUrl, '/api/session', {
      budget: { maxTotalTokens: 0 },
    })
    assert.equal(badSession.status, 400)
    const badUnknown = await postJson(web.baseUrl, '/api/session/budget', {
      budget: { maxTotalTokens: 3, nope: 1 },
    })
    assert.equal(badUnknown.status, 400)

    const unchanged = await requestJson(web.baseUrl, '/api/session')
    assert.deepEqual(unchanged.body.budget, { maxTotalTokens: 3, maxOutputTokens: 2 })

    const cleared = await postJson(web.baseUrl, '/api/session/budget', { budget: null })
    assert.equal(cleared.status, 200)
    assert.equal('budget' in cleared.body, false)
    const clearedSession = await requestJson(web.baseUrl, '/api/session')
    assert.equal('budget' in clearedSession.body, false)
    assert.equal('usage' in clearedSession.body, false)
  } finally {
    await web.close()
    await rm(web.home, { recursive: true, force: true })
    await rm(web.cwd, { recursive: true, force: true })
  }
})

test('an over-budget chat streams an error, records a failed turn, and sends no further request', async () => {
  const web = await openWeb([{ text: 'hello', usage: { inputTokens: 3, outputTokens: 1 } }])
  try {
    const set = await postJson(web.baseUrl, '/api/session/budget', {
      budget: { maxTotalTokens: 3 },
    })
    assert.equal(set.status, 200)

    const first = await postChat(web.baseUrl, 'hello')
    assert.equal(first.status, 200)
    assert.match(first.contentType, /text\/event-stream/)
    const firstErrors = ssePayloads(parseSse(first.text), 'error')
    assert.ok(firstErrors.some((payload) => /budget exceeded/.test(String(payload.message))))
    assert.equal(web.calls(), 1)

    const status = await requestJson(web.baseUrl, '/api/status')
    assert.deepEqual(status.body.budget, { maxTotalTokens: 3 })
    assert.deepEqual(status.body.usage, {
      inputTokens: 3,
      outputTokens: 1,
      totalTokens: 4,
    })

    const turns = await requestJson(web.baseUrl, '/api/turns')
    const turnList = turns.body.turns as Array<{ outcome?: string; attempts?: number }>
    assert.equal(turnList.at(-1)?.outcome, 'failed')
    assert.equal(turnList.at(-1)?.attempts, 1)

    const second = await postChat(web.baseUrl, 'again')
    assert.equal(second.status, 200)
    const secondErrors = ssePayloads(parseSse(second.text), 'error')
    assert.ok(secondErrors.some((payload) => /budget exceeded/.test(String(payload.message))))
    assert.equal(web.calls(), 1)

    const session = await requestJson(web.baseUrl, '/api/session')
    const sessionId = String(session.body.sessionId)
    await web.close()
    const persisted = await readPersistedEvents(web.home, sessionId)
    const ends = persisted.filter((event) => event.type === 'turn/end')
    assert.equal(ends.at(-1)?.data?.outcome, 'failed')
    // 预算失败是这一步的终态，不是 provider 调用失败：真实 attempt 是 completed，
    // 原因落在 step/end 上。
    assert.ok(
      persisted.some(
        (event) =>
          event.type === 'step/end'
          && event.data?.outcome === 'failed'
          && typeof event.data?.error === 'string'
          && event.data.error.includes('budget exceeded'),
      ),
    )
  } finally {
    await web.close()
    await rm(web.home, { recursive: true, force: true })
    await rm(web.cwd, { recursive: true, force: true })
  }
})
