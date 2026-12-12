import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWebHost } from '@new-harness/web'
import { createHarness } from '@new-harness/base'
import { forkSession, listSessions } from '@new-harness/session-persistence-jsonl'
import { withJudgeStub } from './judge-stub.ts'
import type { ProviderFactory } from '@new-harness/llm'

// 验收口径只来自 README 与任务契约：
// - apps/web/README.md：/api/session/plan、approval SSE、system prompt 多一段 plan policy、工具目录不变
// - packages/bundle/core/README.md：plan-policy 段（order 30）与 reviewPlan 失败关闭
// - packages/bundle/base/README.md：reviewPlan 通道、Harness.planning/setPlanning
// - packages/session/persistence-jsonl/README.md：forkSession/listSessions（plan 字段）
// 不读实现源码与既有 spec；策略段的具体措辞不写死，而是从「关闭态 system」与「激活态 system」
// 的差集里取出含 plan 的那一行作为标记，再验证开启/关闭/拒绝/恢复时该标记的出现与消失。

const PLAN_TEXT = '# Plan\n\n1. Inspect the repository and name the failing path.\n2. Apply the smallest fix and run the checks.'

type CapturedRequest = { system: string; tools: string[] }
type ToolCall = { name: string; arguments: string | ((request: unknown) => string) }
type ScriptStep = { text?: string; toolCalls?: ToolCall[]; finishReason?: string }
type ScriptedHarness = {
  agent: { send: (input: { content: string }) => unknown; whenIdle: () => Promise<void> }
  record: { events: () => readonly unknown[] }
  setPlanning: (active: boolean) => Promise<void>
  planning: boolean
  dispose: () => Promise<void>
}

function systemOf(request: unknown): string {
  const value = request as { system?: unknown; messages?: unknown } | null
  if (typeof value?.system === 'string') return value.system
  const messages = Array.isArray(value?.messages) ? value.messages : []
  const system = messages.find((message) => (message as { role?: unknown })?.role === 'system') as
    | { content?: unknown }
    | undefined
  if (!system) return ''
  if (typeof system.content === 'string') return system.content
  if (Array.isArray(system.content)) {
    return system.content
      .map((block) => (typeof (block as { text?: unknown })?.text === 'string' ? (block as { text: string }).text : ''))
      .join('\n')
  }
  return ''
}

function toolNamesOf(request: unknown): string[] {
  const value = request as { tools?: unknown } | null
  const tools = Array.isArray(value?.tools) ? value.tools : []
  return tools
    .map((tool) => {
      const entry = tool as { name?: unknown; function?: { name?: unknown } }
      return typeof entry?.name === 'string' ? entry.name : typeof entry?.function?.name === 'string' ? entry.function.name : ''
    })
    .filter((name) => name.length > 0)
}

function planToolArguments(request: unknown): string {
  const value = request as { tools?: unknown } | null
  const tools = Array.isArray(value?.tools) ? value.tools : []
  const tool = tools.find((entry) => {
    const item = entry as { name?: unknown; function?: { name?: unknown } }
    return (item?.name ?? item?.function?.name) === 'exit_plan'
  }) as
    | { parameters?: unknown; inputSchema?: unknown; function?: { parameters?: unknown } }
    | undefined
  const parameters = (tool?.parameters ?? tool?.inputSchema ?? tool?.function?.parameters ?? {}) as {
    properties?: Record<string, unknown>
    required?: unknown
  }
  const properties = parameters.properties ?? {}
  const required = Array.isArray(parameters.required)
    ? parameters.required.filter((entry): entry is string => typeof entry === 'string')
    : []
  const key =
    required.find((entry) => /plan/i.test(entry)) ??
    Object.keys(properties).find((entry) => /plan/i.test(entry)) ??
    required[0] ??
    Object.keys(properties)[0] ??
    'plan'
  return JSON.stringify({ [key]: PLAN_TEXT })
}

function scriptedProvider(steps: ScriptStep[], captured: CapturedRequest[]): unknown {
  let index = 0
  let callSeq = 0
  const factory = (_route: unknown) => ({
    async *stream(request: unknown) {
      captured.push({ system: systemOf(request), tools: toolNamesOf(request) })
      const step = steps[Math.min(index, steps.length - 1)] ?? { text: '' }
      index += 1
      for (const call of step.toolCalls ?? []) {
        callSeq += 1
        yield {
          type: 'tool-call',
          callId: `acceptance-call-${callSeq}`,
          name: call.name,
          arguments: typeof call.arguments === 'function' ? call.arguments(request) : call.arguments,
        }
      }
      if (step.text) yield { type: 'text-delta', text: step.text }
      yield {
        type: 'done',
        finishReason: step.finishReason ?? (step.toolCalls?.length ? 'tool-calls' : 'stop'),
      }
    },
  })
  return factory
}

function addedText(active: string, inactive: string): string {
  let start = 0
  while (start < active.length && start < inactive.length && active[start] === inactive[start]) start += 1
  let endActive = active.length
  let endInactive = inactive.length
  while (endActive > start && endInactive > start && active[endActive - 1] === inactive[endInactive - 1]) {
    endActive -= 1
    endInactive -= 1
  }
  return active.slice(start, endActive)
}

function planMarker(active: string, inactive: string): string {
  const added = addedText(active, inactive)
  const line = added
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0 && /plan/i.test(entry))
  assert.ok(
    line,
    `planning was switched on but the active system prompt added no plan line; added segment: ${JSON.stringify(added)}`,
  )
  return line
}

async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

type CaseDirs = { root: string; home: string; cwd: string; dist: string }

async function makeCase(prefix: string): Promise<CaseDirs> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  const dist = join(root, 'dist')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  await mkdir(dist, { recursive: true })
  await writeFile(
    join(dist, 'index.html'),
    '<!doctype html><html><head><title>acceptance</title></head><body><div id="root"></div></body></html>',
  )
  return { root, home, cwd, dist }
}

type HostHandle = { base: string; stop: () => Promise<void> }

async function launchHost(caseDirs: CaseDirs, llmFactory: unknown): Promise<HostHandle> {
  const previous = process.env.HARNESS_DIST
  process.env.HARNESS_DIST = caseDirs.dist
  const start = startWebHost as unknown as (options: Record<string, unknown>) => Promise<unknown>
  let raw: unknown
  try {
    raw = await start({ cwd: caseDirs.cwd, home: caseDirs.home, port: 0, llmFactory: withJudgeStub(llmFactory as ProviderFactory) })
  } catch (error) {
    if (previous === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previous
    throw error
  }

  const record = raw as Record<string, unknown>
  let base: string | undefined
  for (const value of Object.values(record)) {
    if (typeof value === 'string' && /^https?:\/\//.test(value)) base = value
  }
  if (!base && typeof record.port === 'number') base = `http://127.0.0.1:${record.port}`
  if (!base) {
    const server = (record.server ?? (typeof record.address === 'function' ? raw : undefined)) as
      | { address?: () => unknown }
      | undefined
    const address = server?.address?.()
    if (address && typeof address === 'object' && typeof (address as { port?: unknown }).port === 'number') {
      base = `http://127.0.0.1:${(address as { port: number }).port}`
    }
  }
  assert.ok(base, `startWebHost returned no reachable URL: ${JSON.stringify(Object.keys(record))}`)
  const cleanupTarget = raw
  return {
    base: base.replace(/\/$/, ''),
    stop: async () => {
      try {
        const handle = cleanupTarget as Record<string, unknown>
        for (const key of ['dispose', 'close', 'stop']) {
          const close = handle[key]
          if (typeof close === 'function') {
            await (close as () => unknown).call(cleanupTarget)
            return
          }
        }
        const server = (handle.server ?? (typeof handle.address === 'function' ? cleanupTarget : undefined)) as
          | { close?: (callback: (error?: Error) => void) => void; closeAllConnections?: () => void }
          | undefined
        if (server?.close) {
          server.closeAllConnections?.()
          await new Promise<void>((resolve, reject) => {
            server.close?.((error?: Error) => (error ? reject(error) : resolve()))
          })
        }
      } finally {
        if (previous === undefined) delete process.env.HARNESS_DIST
        else process.env.HARNESS_DIST = previous
      }
    },
  }
}

async function api(
  base: string,
  path: string,
  options: { method?: string; body?: string; sessionId?: string } = {},
): Promise<Response> {
  const headers = new Headers()
  headers.set('content-type', 'application/json')
  if (options.sessionId) headers.set('x-session-id', options.sessionId)
  return fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body,
  })
}

async function createSession(base: string): Promise<string> {
  const response = await api(base, '/api/session', { method: 'POST', body: '{}' })
  if (response.status !== 200) {
    assert.fail(`POST /api/session failed with ${response.status}: ${await response.text()}`)
  }
  const body = (await response.json()) as { sessionId?: string }
  assert.ok(body.sessionId, 'POST /api/session did not return a sessionId')
  return body.sessionId
}

type SseEvent = { type: string; data: unknown }

function parseSseFrame(raw: string): SseEvent | undefined {
  let eventName = ''
  const dataLines: string[] = []
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) eventName = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  const text = dataLines.join('\n')
  if (!text && !eventName) return undefined
  let data: unknown = text
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }
  const typed = data as { type?: unknown } | null
  const type =
    eventName ||
    (typed && typeof typed === 'object' && typeof typed.type === 'string' ? typed.type : '')
  return type ? { type, data } : undefined
}

async function chat(
  base: string,
  sessionId: string,
  message: string,
  onApproval: (approval: Record<string, unknown>) => Promise<void>,
): Promise<SseEvent[]> {
  const response = await api(base, '/api/chat', {
    method: 'POST',
    sessionId,
    body: JSON.stringify({ message }),
  })
  if (response.status !== 200) {
    assert.fail(`POST /api/chat failed with ${response.status}: ${await response.text()}`)
  }
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
  assert.ok(response.body, 'POST /api/chat returned no body')

  const events: SseEvent[] = []
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const consume = async (frame: string) => {
    const event = parseSseFrame(frame)
    if (!event) return
    events.push(event)
    if (event.type === 'approval') await onApproval(event.data as Record<string, unknown>)
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
    let boundary = buffer.indexOf('\n\n')
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      await consume(frame)
      boundary = buffer.indexOf('\n\n')
    }
  }
  if (buffer.trim()) await consume(buffer)
  return events
}

function findEvent(events: SseEvent[], type: string): SseEvent | undefined {
  return events.find((event) => event.type === type)
}

function toolResultOf(events: SseEvent[]): { content: string; isError: boolean } {
  const event = findEvent(events, 'tool-result')
  assert.ok(event, 'chat stream contained no tool-result event')
  const data = event.data as { content?: unknown; isError?: unknown }
  return { content: String(data.content ?? ''), isError: Boolean(data.isError) }
}

async function planning(base: string, sessionId: string): Promise<boolean> {
  const response = await api(base, '/api/session', { sessionId })
  assert.equal(response.status, 200)
  const body = (await response.json()) as { plan?: unknown }
  assert.equal(typeof body.plan, 'boolean', 'GET /api/session must expose a boolean plan field')
  return body.plan as boolean
}

async function setPlan(base: string, sessionId: string, active: boolean): Promise<boolean> {
  const response = await api(base, '/api/session/plan', {
    method: 'POST',
    sessionId,
    body: JSON.stringify({ active }),
  })
  if (response.status !== 200) {
    assert.fail(`POST /api/session/plan failed with ${response.status}: ${await response.text()}`)
  }
  const body = (await response.json()) as { sessionId?: unknown; plan?: unknown }
  assert.equal(body.sessionId, sessionId, 'plan switch answered for another session')
  assert.equal(typeof body.plan, 'boolean')
  return body.plan as boolean
}

async function statusPlan(base: string): Promise<boolean> {
  const response = await api(base, '/api/status')
  assert.equal(response.status, 200)
  const body = (await response.json()) as { plan?: unknown }
  assert.equal(typeof body.plan, 'boolean', 'GET /api/status must expose a boolean plan field')
  return body.plan as boolean
}

async function listPlan(base: string, sessionId: string): Promise<boolean> {
  const response = await api(base, '/api/sessions')
  assert.equal(response.status, 200)
  const body = (await response.json()) as { sessions?: unknown }
  const rows = Array.isArray(body.sessions) ? body.sessions : Array.isArray(body) ? (body as unknown[]) : []
  const row = rows.find((entry) => (entry as { id?: unknown })?.id === sessionId) as
    | { plan?: unknown }
    | undefined
  assert.ok(row, `GET /api/sessions did not list ${sessionId}: ${JSON.stringify(body).slice(0, 500)}`)
  assert.equal(typeof row.plan, 'boolean', 'GET /api/sessions rows must expose a boolean plan field')
  return row.plan as boolean
}

async function readSessionId(value: unknown): Promise<string | undefined> {
  if (typeof value === 'string') return value
  const record = value as { id?: unknown; sessionId?: unknown; session?: { id?: unknown } } | null
  if (!record || typeof record !== 'object') return undefined
  if (typeof record.id === 'string') return record.id
  if (typeof record.sessionId === 'string') return record.sessionId
  if (typeof record.session?.id === 'string') return record.session.id
  return undefined
}

test('planning stream: policy section, unchanged catalog, approval, status and lists', async () => {
  const caseDirs = await makeCase('dsh-web-plan-approve-')
  const captured: CapturedRequest[] = []
  const steps: ScriptStep[] = [
    { text: 'baseline answer' },
    { toolCalls: [{ name: 'exit_plan', arguments: planToolArguments }] },
    { text: 'approved and executed' },
    { text: 'plain answer after planning' },
  ]
  const llmFactory = scriptedProvider(steps, captured)
  let host: HostHandle | undefined
  try {
    host = await launchHost(caseDirs, llmFactory)
    const base = host.base
    const sessionId = await createSession(base)

    const baselineEvents = await withTimeout(chat(base, sessionId, 'baseline', async () => {}), 30_000, 'baseline chat')
    assert.ok(findEvent(baselineEvents, 'done'), 'baseline chat did not finish')
    assert.equal(captured.length, 1)
    const baseline = captured[0]!
    assert.ok(baseline.system.length > 0, 'baseline request carried no system prompt')
    assert.ok(baseline.tools.includes('exit_plan'), 'exit_plan must be advertised while planning is off')

    assert.equal(await setPlan(base, sessionId, true), true)
    assert.equal(await planning(base, sessionId), true)
    assert.equal(await statusPlan(base), true)
    assert.equal(await listPlan(base, sessionId), true)

    let approved = false
    const events = await withTimeout(
      chat(base, sessionId, 'work out the plan', async (approval) => {
        assert.equal(approval.kind, 'plan', 'plan review approval event must carry kind "plan"')
        assert.equal(approval.plan, PLAN_TEXT, 'approval event must carry the exact plan text')
        assert.equal(approval.sessionId, sessionId, 'approval event must be bound to the session')
        assert.equal(typeof approval.id, 'string')

        const wrong = await api(base, '/api/approval', {
          method: 'POST',
          sessionId: 'some-other-session',
          body: JSON.stringify({ id: approval.id, allow: true }),
        })
        const wrongText = await wrong.text()
        let wrongBody: { resolved?: unknown } = {}
        try {
          wrongBody = JSON.parse(wrongText) as { resolved?: unknown }
        } catch {
          wrongBody = {}
        }
        assert.ok(
          !wrong.ok || wrongBody.resolved !== true,
          `a mismatched x-session-id must not resolve the plan review (status ${wrong.status}, body ${wrongText})`,
        )

        const response = await api(base, '/api/approval', {
          method: 'POST',
          sessionId,
          body: JSON.stringify({ id: approval.id, allow: true }),
        })
        assert.equal(response.status, 200, `POST /api/approval failed with ${response.status}`)
        const body = (await response.json()) as { resolved?: unknown }
        assert.equal(body.resolved, true, 'approval response must report resolved: true')
        approved = true
      }),
      30_000,
      'plan review chat',
    )
    assert.equal(approved, true, 'the plan review was never delivered as an approval event')

    const toolEvent = findEvent(events, 'tool')
    assert.ok(toolEvent, 'chat stream contained no tool event')
    assert.equal((toolEvent.data as { name?: unknown }).name, 'exit_plan')

    const result = toolResultOf(events)
    assert.equal(result.isError, false, 'approved plan review must not produce an error tool result')
    assert.match(result.content, /"approved"\s*:\s*true/, 'approved plan review must return {"approved":true}')

    assert.equal(captured.length, 3, `expected three model requests, saw ${captured.length}`)
    const active = captured[1]!
    const afterApproval = captured[2]!
    const marker = planMarker(active.system, baseline.system)
    assert.ok(active.system.includes(marker), 'active request system prompt must contain the plan policy line')
    assert.ok(active.tools.includes('exit_plan'), 'tool catalog must keep exit_plan while planning')
    assert.ok(!afterApproval.system.includes(marker), 'the request after approval must drop the plan policy line')
    assert.ok(afterApproval.tools.includes('exit_plan'), 'tool catalog must keep exit_plan after approval')

    assert.equal(await planning(base, sessionId), false)
    assert.equal(await statusPlan(base), false)
    assert.equal(await listPlan(base, sessionId), false)

    const badBody = await api(base, '/api/session/plan', {
      method: 'POST',
      sessionId,
      body: JSON.stringify({ active: 'yes' }),
    })
    assert.equal(badBody.status, 400, 'a non-boolean active value must be rejected with 400')

    const unknownSession = await api(base, '/api/session/plan', {
      method: 'POST',
      sessionId: 'session-that-does-not-exist',
      body: JSON.stringify({ active: true }),
    })
    assert.equal(unknownSession.status, 404, 'an unknown session must be rejected with 404')

    await withTimeout(chat(base, sessionId, 'after approval', async () => {}), 30_000, 'post-approval chat')
    assert.equal(captured.length, 4)
    assert.ok(!captured[3]!.system.includes(marker), 'a later inactive request must not regain the plan policy line')
  } finally {
    if (host) await host.stop()
    await rm(caseDirs.root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('planning stream: rejection keeps planning and the policy section', async () => {
  const caseDirs = await makeCase('dsh-web-plan-reject-')
  const captured: CapturedRequest[] = []
  const steps: ScriptStep[] = [
    { text: 'baseline answer' },
    { toolCalls: [{ name: 'exit_plan', arguments: planToolArguments }] },
    { text: 'keep planning' },
    { text: 'still planning later' },
  ]
  const llmFactory = scriptedProvider(steps, captured)
  let host: HostHandle | undefined
  try {
    host = await launchHost(caseDirs, llmFactory)
    const base = host.base
    const sessionId = await createSession(base)

    await withTimeout(chat(base, sessionId, 'baseline', async () => {}), 30_000, 'baseline chat')
    assert.equal(captured.length, 1)
    const baseline = captured[0]!

    assert.equal(await setPlan(base, sessionId, true), true)

    let rejected = false
    const events = await withTimeout(
      chat(base, sessionId, 'try a plan', async (approval) => {
        assert.equal(approval.kind, 'plan')
        const response = await api(base, '/api/approval', {
          method: 'POST',
          sessionId,
          body: JSON.stringify({ id: approval.id, allow: false }),
        })
        assert.equal(response.status, 200)
        const body = (await response.json()) as { resolved?: unknown }
        assert.equal(body.resolved, true)
        rejected = true
      }),
      30_000,
      'rejected plan review chat',
    )
    assert.equal(rejected, true, 'the plan review was never delivered as an approval event')

    const result = toolResultOf(events)
    assert.equal(result.isError, true, 'a rejected plan review must produce an error tool result')

    assert.equal(captured.length, 3)
    const active = captured[1]!
    const afterRejection = captured[2]!
    const marker = planMarker(active.system, baseline.system)
    assert.ok(active.system.includes(marker))
    assert.ok(afterRejection.system.includes(marker), 'after rejection the next request must keep the plan policy line')
    assert.ok(afterRejection.tools.includes('exit_plan'))

    assert.equal(await planning(base, sessionId), true)
    assert.equal(await statusPlan(base), true)
    assert.equal(await listPlan(base, sessionId), true)

    await withTimeout(chat(base, sessionId, 'try again', async () => {}), 30_000, 'post-rejection chat')
    assert.equal(captured.length, 4)
    assert.ok(captured[3]!.system.includes(marker), 'plan policy must survive into later requests')
  } finally {
    if (host) await host.stop()
    await rm(caseDirs.root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('planning stream: resume from the same home keeps plan and its policy section', async () => {
  const caseDirs = await makeCase('dsh-web-plan-resume-')
  const captured: CapturedRequest[] = []
  const steps: ScriptStep[] = [
    { text: 'baseline answer' },
    { text: 'planned answer' },
    { text: 'resumed answer' },
  ]
  const llmFactory = scriptedProvider(steps, captured)
  let firstHost: HostHandle | undefined
  let secondHost: HostHandle | undefined
  try {
    firstHost = await launchHost(caseDirs, llmFactory)
    const sessionId = await createSession(firstHost.base)
    await withTimeout(chat(firstHost.base, sessionId, 'baseline', async () => {}), 30_000, 'baseline chat')
    assert.equal(await setPlan(firstHost.base, sessionId, true), true)
    await withTimeout(chat(firstHost.base, sessionId, 'plan it', async () => {}), 30_000, 'active chat')
    assert.equal(captured.length, 2)
    const marker = planMarker(captured[1]!.system, captured[0]!.system)
    await firstHost.stop()
    firstHost = undefined

    secondHost = await launchHost(caseDirs, llmFactory)
    const resume = await api(secondHost.base, '/api/session', {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    })
    assert.equal(resume.status, 200)
    const resumed = (await resume.json()) as { sessionId?: unknown }
    assert.equal(resumed.sessionId, sessionId)

    assert.equal(await planning(secondHost.base, sessionId), true, 'resume must keep planning true')
    assert.equal(await statusPlan(secondHost.base), true)
    assert.equal(await listPlan(secondHost.base, sessionId), true)

    await withTimeout(
      chat(secondHost.base, sessionId, 'continue', async () => {}),
      30_000,
      'resumed chat',
    )
    assert.equal(captured.length, 3)
    assert.ok(
      captured[2]!.system.includes(marker),
      'the first request after resume must still contain the plan policy line',
    )
  } finally {
    if (firstHost) await firstHost.stop()
    if (secondHost) await secondHost.stop()
    await rm(caseDirs.root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('forkSession copies planning into the new session header', async () => {
  const caseDirs = await makeCase('dsh-web-plan-fork-')
  const captured: CapturedRequest[] = []
  const llmFactory = scriptedProvider([{ text: 'fork seed' }], captured)
  let harness: ScriptedHarness | undefined
  try {
    const create = createHarness as unknown as (options: Record<string, unknown>) => Promise<ScriptedHarness>
    harness = await create({ cwd: caseDirs.cwd, home: caseDirs.home, llmFactory })
    harness.agent.send({ content: 'seed the fork' })
    await harness.agent.whenIdle()
    await harness.setPlanning(true)
    assert.equal(harness.planning, true, 'setPlanning(true) must activate planning')
    await harness.dispose()
    harness = undefined

    const list = listSessions as unknown as (home: string) => Promise<Array<{ id: string; plan?: boolean }>>
    const fork = forkSession as unknown as (home: string, id: string) => Promise<unknown>
    const before = await list(caseDirs.home)
    const original = before.find((entry) => entry.plan === true)
    assert.ok(original, `no session with plan=true was persisted: ${JSON.stringify(before)}`)
    const beforeIds = new Set(before.map((entry) => entry.id))

    const returned = await fork(caseDirs.home, original.id)
    const after = await list(caseDirs.home)
    let forkId = await readSessionId(returned)
    if (!forkId || !after.some((entry) => entry.id === forkId)) {
      forkId = after.find((entry) => !beforeIds.has(entry.id))?.id
    }
    assert.ok(forkId, `forkSession created no visible session: ${JSON.stringify(after)}`)
    assert.notEqual(forkId, original.id)
    const forked = after.find((entry) => entry.id === forkId)
    assert.ok(forked, 'the forked session is missing from listSessions')
    assert.equal(forked.plan, true, 'forkSession must copy the planning header field')
    assert.equal(after.find((entry) => entry.id === original.id)?.plan, true, 'the source session must stay unchanged')
  } finally {
    if (harness) await harness.dispose()
    await rm(caseDirs.root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('exit_plan without a review channel fails closed and keeps planning', async () => {
  const caseDirs = await makeCase('dsh-web-plan-no-review-')
  const captured: CapturedRequest[] = []
  const steps: ScriptStep[] = [
    { toolCalls: [{ name: 'exit_plan', arguments: planToolArguments }] },
    { text: 'after the failed exit' },
  ]
  const llmFactory = scriptedProvider(steps, captured)
  let harness: ScriptedHarness | undefined
  try {
    const create = createHarness as unknown as (options: Record<string, unknown>) => Promise<ScriptedHarness>
    // 故意不传 reviewPlan：按 packages/bundle/base/README.md 应失败关闭。
    harness = await create({ cwd: caseDirs.cwd, home: caseDirs.home, llmFactory })
    await harness.setPlanning(true)
    harness.agent.send({ content: 'present a plan' })
    await harness.agent.whenIdle()

    const events = harness.record.events() as Array<{ type?: string; data?: { content?: unknown; isError?: unknown } }>
    const results = events.filter((event) => event.type === 'tool/result')
    assert.ok(results.length > 0, 'exit_plan produced no tool/result event')
    const result = results[results.length - 1]!
    assert.equal(result.data?.isError, true, 'exit_plan without a review channel must be an error result')
    const content = String(result.data?.content ?? '')
    assert.match(content, /no plan review channel/, `tool result must name the missing channel, got: ${content}`)
    assert.equal(harness.planning, true, 'a failed exit must leave planning active')

    assert.ok(captured.length > 0)
    assert.ok(
      captured[0]!.tools.includes('exit_plan'),
      'the tool must stay advertised in the active planning catalog',
    )
  } finally {
    if (harness) await harness.dispose()
    await rm(caseDirs.root, { recursive: true, force: true, maxRetries: 3 })
  }
})
