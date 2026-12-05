import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWebHost } from '@new-harness/web'
import type { StreamEvent } from '@new-harness/llm'
import {
  defaultSelection,
  flattenTrace,
  timingOf,
  traceViewState,
} from '../../../packages/client-ui/inspector/src/trace.ts'

const MESSAGE = 'read a.txt'

interface Fixture {
  root: string
  home: string
  cwd: string
  dist: string
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-trace-acceptance-'))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  const dist = join(root, 'dist')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  await mkdir(dist, { recursive: true })
  await writeFile(join(cwd, 'a.txt'), 'hello trace\n')
  await writeFile(join(dist, 'index.html'), '<!doctype html><html><body>fixture</body></html>')
  return { root, home, cwd, dist }
}

interface RawSpan {
  kind: string
  id: string
  name: string
  startSeq: number
  endSeq?: number
  startAt: number
  endAt?: number
  durationMs: number
  status: string
  attributes: Record<string, unknown>
}

interface RawStep extends RawSpan {
  step: number
  phase?: string
  node?: string
  models: RawSpan[]
  tools: Array<RawSpan & { callId?: string }>
}

interface RawTurn extends RawSpan {
  turn: number
  steps: RawStep[]
  toolCount: number
  modelCalls: number
  outcome?: string
}

interface TraceBody {
  schemaVersion: number
  sessionId: string
  trace: RawTurn[]
}

interface ErrorBody {
  error?: string
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function getJson(url: string): Promise<{ status: number; body: TraceBody & ErrorBody }> {
  const response = await fetch(url)
  return { status: response.status, body: await response.json() as TraceBody & ErrorBody }
}

async function pollTrace(
  baseUrl: string,
  sessionId: string | undefined,
  settled: (body: TraceBody) => boolean,
  timeoutMs = 8000,
): Promise<TraceBody> {
  const deadline = Date.now() + timeoutMs
  let last: TraceBody | undefined
  while (Date.now() < deadline) {
    const query = sessionId === undefined ? '' : `?sessionId=${encodeURIComponent(sessionId)}`
    const { status, body } = await getJson(`${baseUrl}/api/trace${query}`)
    assert.equal(status, 200)
    last = body
    if (settled(body)) return body
    await sleep(50)
  }
  assert.fail(`trace did not reach the expected state: ${JSON.stringify(last)?.slice(0, 800)}`)
}

/** 读取会话 JSONL 中除 header 外的 record 事件。 */
async function readRecordEvents(home: string, sessionId: string): Promise<Array<{ type: string; data: Record<string, unknown> }>> {
  const text = await readFile(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8')
  return text
    .trimEnd()
    .split('\n')
    .slice(1)
    .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> })
}

/** 脚本 provider: gate 回 act, 然后 read_file, 再收尾。 */
function scriptedThinkGate(slow?: Promise<void>, onSlowStart?: () => void): () => { stream(): AsyncIterable<StreamEvent> } {
  let call = 0
  return () => ({
    async *stream(): AsyncIterable<StreamEvent> {
      call += 1
      if (call === 1) {
        yield { type: 'text-delta', text: 'act' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      if (call === 2) {
        yield { type: 'text-delta', text: 'working' }
        if (slow !== undefined) {
          onSlowStart?.()
          await slow
        }
        yield { type: 'tool-call', callId: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }
        yield { type: 'done', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'finished' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
}

const previousDist = process.env.HARNESS_DIST

test('think-gate 运行产生 turn → step → model/tool 树，phase/node 与 record 的 step/start 一致', async () => {
  const fixture = await createFixture()
  process.env.HARNESS_DIST = fixture.dist
  let host: Awaited<ReturnType<typeof startWebHost>> | undefined
  try {
    host = await startWebHost({
      port: 0,
      home: fixture.home,
      cwd: fixture.cwd,
      preset: 'think-gate',
      route: { provider: 'scripted', model: 'model-1' },
      llmFactory: scriptedThinkGate(),
    })

    const session = await getJson(`${host.url}/api/session`)
    assert.equal(session.status, 200)
    const sessionId = session.body.sessionId
    assert.ok(sessionId)

    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: MESSAGE }),
    })
    assert.equal(chat.status, 200)
    assert.match(chat.headers.get('content-type') ?? '', /text\/event-stream/)
    assert.match(await chat.text(), /event: done/)

    const body = await pollTrace(host.url, sessionId, (trace) => trace.trace[0]?.status === 'ok')
    assert.equal(body.schemaVersion, 1)
    assert.equal(body.sessionId, sessionId)
    assert.equal(body.trace.length, 1)

    const turn = body.trace[0]
    assert.equal(turn.kind, 'turn')
    assert.equal(turn.turn, 1)
    assert.equal(turn.id, 'turn-1')
    assert.equal(turn.name, 'turn 1')
    assert.equal(turn.status, 'ok')
    assert.equal(turn.outcome, 'completed')
    assert.equal(typeof turn.startSeq, 'number')
    assert.equal(typeof turn.endSeq, 'number')
    assert.ok((turn.endSeq as number) >= turn.startSeq)
    assert.equal(typeof turn.startAt, 'number')
    assert.equal(typeof turn.endAt, 'number')
    assert.equal(turn.durationMs, Math.max(0, (turn.endAt as number) - turn.startAt))
    assert.equal(turn.attributes.input, MESSAGE)
    assert.equal(turn.modelCalls, 3)
    assert.equal(turn.toolCount, 1)

    assert.equal(turn.steps.length, 3)
    assert.deepEqual(
      turn.steps.map((step) => [step.step, step.phase, step.node]),
      [
        [1, 'gate', 'gate'],
        [2, 'react', 'work'],
        [3, 'react', 'work'],
      ],
    )

    for (const step of turn.steps) {
      assert.equal(step.kind, 'step')
      assert.equal(step.status, 'ok')
      assert.equal(typeof step.startSeq, 'number')
      assert.equal(typeof step.endSeq, 'number')
      assert.equal(typeof step.startAt, 'number')
      assert.equal(typeof step.endAt, 'number')
      assert.equal(typeof step.durationMs, 'number')
      assert.ok(step.durationMs >= 0)
      assert.equal(step.durationMs, Math.max(0, (step.endAt as number) - step.startAt))

      assert.equal(step.models.length, 1)
      const model = step.models[0]
      assert.equal(model.kind, 'model')
      assert.equal(model.name, 'scripted/model-1')
      assert.equal(model.status, 'ok')
      assert.equal(typeof model.startSeq, 'number')
      assert.equal(typeof model.endSeq, 'number')
      assert.equal(typeof model.startAt, 'number')
      assert.equal(typeof model.endAt, 'number')
      assert.ok(model.durationMs >= 0)
      assert.equal(model.durationMs, Math.max(0, (model.endAt as number) - model.startAt))
      assert.equal(model.attributes.provider, 'scripted')
      assert.equal(model.attributes.model, 'model-1')
    }

    assert.equal(turn.steps[0].tools.length, 0)
    assert.equal(turn.steps[1].tools.length, 1)
    const tool = turn.steps[1].tools[0]
    assert.equal(tool.kind, 'tool')
    assert.equal(tool.name, 'read_file')
    assert.equal(tool.callId, 'c1')
    assert.equal(tool.status, 'ok')
    assert.equal(typeof tool.startSeq, 'number')
    assert.equal(typeof tool.endSeq, 'number')
    assert.ok(tool.durationMs >= 0)
    assert.equal(tool.durationMs, Math.max(0, (tool.endAt as number) - tool.startAt))

    // phase/node 不是投影猜出来的，而是 record 的 step/start 事实。
    const events = await readRecordEvents(fixture.home, sessionId)
    const stepStarts = events.filter((event) => event.type === 'step/start')
    assert.equal(stepStarts.length, turn.steps.length)
    assert.equal(events.filter((event) => event.type === 'turn/start').length, 1)
    assert.equal(events.filter((event) => event.type === 'turn/end').length, 1)
    turn.steps.forEach((step, index) => {
      assert.equal(step.phase, stepStarts[index].data.phase)
      assert.equal(step.node, stepStarts[index].data.node)
    })

    // 省略 sessionId 时按 README 取当前会话。
    const implicit = await getJson(`${host.url}/api/trace`)
    assert.equal(implicit.status, 200)
    assert.equal(implicit.body.sessionId, sessionId)
    assert.equal(implicit.body.trace.length, 1)
  } finally {
    await host?.close()
    if (previousDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previousDist
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('缺 sessionId 走当前会话；空 sessionId 400；未知会话 404', async () => {
  const fixture = await createFixture()
  process.env.HARNESS_DIST = fixture.dist
  let host: Awaited<ReturnType<typeof startWebHost>> | undefined
  try {
    host = await startWebHost({
      port: 0,
      home: fixture.home,
      cwd: fixture.cwd,
      llmFactory: scriptedThinkGate(),
    })

    const current = await getJson(`${host.url}/api/session`)
    assert.equal(current.status, 200)
    assert.ok(current.body.sessionId)

    const implicit = await getJson(`${host.url}/api/trace`)
    assert.equal(implicit.status, 200)
    assert.equal(implicit.body.schemaVersion, 1)
    assert.equal(implicit.body.sessionId, current.body.sessionId)
    assert.deepEqual(implicit.body.trace, [])

    const explicit = await getJson(`${host.url}/api/trace?sessionId=${encodeURIComponent(current.body.sessionId)}`)
    assert.equal(explicit.status, 200)
    assert.equal(explicit.body.sessionId, current.body.sessionId)
    assert.deepEqual(explicit.body.trace, [])

    const empty = await getJson(`${host.url}/api/trace?sessionId=`)
    assert.equal(empty.status, 400)
    assert.equal(typeof empty.body.error, 'string')

    const unknown = await getJson(`${host.url}/api/trace?sessionId=does-not-exist`)
    assert.equal(unknown.status, 404)
    assert.match(unknown.body.error ?? '', /not found/)
  } finally {
    await host?.close()
    if (previousDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previousDist
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('没有 step/start 的旧日志不伪造 phase/node', async () => {
  const fixture = await createFixture()
  process.env.HARNESS_DIST = fixture.dist
  const writeLegacy = async (id: string, events: Array<{ type: string; data: Record<string, unknown> }>) => {
    await mkdir(join(fixture.home, 'sessions'), { recursive: true })
    const header = {
      format: 'new-harness.session',
      version: 2,
      recordId: id,
      meta: {},
      hidden: [],
      session: { createdAt: Date.now() - 1000, provider: 'scripted', model: 'legacy-model', title: 'legacy' },
    }
    const lines = [
      JSON.stringify(header),
      ...events.map((event, index) => JSON.stringify({
        seq: index,
        time: Date.now() + index,
        type: event.type,
        data: event.data,
      })),
    ]
    await writeFile(join(fixture.home, 'sessions', `${id}.jsonl`), `${lines.join('\n')}\n`)
  }

  await writeLegacy('legacy-implicit', [
    { type: 'turn/start', data: { input: 'legacy question' } },
    { type: 'user/message', data: { content: 'legacy question' } },
    { type: 'assistant/message', data: { content: 'legacy answer', toolCalls: [] } },
    { type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
  ])
  await writeLegacy('legacy-synthetic', [
    { type: 'user/message', data: { content: 'older question' } },
    { type: 'assistant/message', data: { content: 'older answer', toolCalls: [] } },
  ])

  let host: Awaited<ReturnType<typeof startWebHost>> | undefined
  try {
    host = await startWebHost({ port: 0, home: fixture.home, cwd: fixture.cwd, llmFactory: scriptedThinkGate() })

    const implicit = await getJson(`${host.url}/api/trace?sessionId=legacy-implicit`)
    assert.equal(implicit.status, 200)
    assert.equal(implicit.body.trace.length, 1)
    const implicitStep = implicit.body.trace[0].steps[0]
    assert.equal(implicitStep.status, 'ok')
    assert.equal('phase' in implicitStep, false)
    assert.equal('node' in implicitStep, false)
    assert.equal(implicitStep.attributes.implicit, true)

    const synthetic = await getJson(`${host.url}/api/trace?sessionId=legacy-synthetic`)
    assert.equal(synthetic.status, 200)
    assert.equal(synthetic.body.trace.length, 1)
    const syntheticStep = synthetic.body.trace[0].steps[0]
    assert.equal(syntheticStep.status, 'ok')
    assert.equal('phase' in syntheticStep, false)
    assert.equal('node' in syntheticStep, false)
    assert.equal(syntheticStep.attributes.synthetic, true)
    assert.equal(syntheticStep.models[0].name, 'model')
  } finally {
    await host?.close()
    if (previousDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previousDist
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('进行中的 turn/step/model span 状态为 running 且没有结束 seq', async () => {
  const fixture = await createFixture()
  process.env.HARNESS_DIST = fixture.dist
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let reachedSlowPoint!: () => void
  const slowPoint = new Promise<void>((resolve) => { reachedSlowPoint = resolve })
  let host: Awaited<ReturnType<typeof startWebHost>> | undefined
  let chatText: Promise<string> | undefined
  try {
    host = await startWebHost({
      port: 0,
      home: fixture.home,
      cwd: fixture.cwd,
      preset: 'think-gate',
      route: { provider: 'scripted', model: 'model-1' },
      llmFactory: scriptedThinkGate(gate, reachedSlowPoint),
    })

    const session = await getJson(`${host.url}/api/session`)
    const sessionId = session.body.sessionId
    const chat = fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: MESSAGE }),
    }).then(async (response) => {
      assert.equal(response.status, 200)
      return response.text()
    })
    chatText = chat

    await Promise.race([
      slowPoint,
      sleep(8000).then(() => { throw new Error('scripted provider never reached the slow point') }),
    ])

    const mid = await pollTrace(
      host.url,
      sessionId,
      (trace) => trace.trace[0]?.steps.length === 2 && trace.trace[0].steps[1].status === 'running',
    )
    const turn = mid.trace[0]
    assert.equal(turn.status, 'running')
    assert.equal(turn.endSeq, undefined)
    const runningStep = turn.steps[1]
    assert.equal(runningStep.status, 'running')
    assert.equal(runningStep.endSeq, undefined)
    assert.equal(runningStep.phase, 'react')
    assert.equal(runningStep.node, 'work')
    assert.equal(runningStep.models.length, 1)
    const runningModel = runningStep.models[0]
    assert.equal(runningModel.status, 'running')
    assert.equal(runningModel.endSeq, undefined)
    // 前一步在慢步开始前已经收尾，证明读取的是同一份真实 record。
    assert.equal(turn.steps[0].status, 'ok')
    assert.equal(typeof turn.steps[0].endSeq, 'number')

    release()
    assert.match(await chat, /event: done/)

    const settled = await pollTrace(host.url, sessionId, (trace) => trace.trace[0]?.status === 'ok')
    const finished = settled.trace[0]
    assert.equal(typeof finished.endSeq, 'number')
    for (const step of finished.steps) {
      assert.equal(step.status, 'ok')
      assert.equal(typeof step.endSeq, 'number')
      for (const model of step.models) {
        assert.equal(model.status, 'ok')
        assert.equal(typeof model.endSeq, 'number')
      }
    }
  } finally {
    release()
    await chatText?.catch(() => undefined)
    await host?.close()
    if (previousDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previousDist
    await rm(fixture.root, { recursive: true, force: true })
  }
})

// ---- 前端轨迹纯逻辑（公开导出，不读实现） ----

type TracePayload = NonNullable<Parameters<typeof traceViewState>[0]>
type TraceTurn = TracePayload['trace'][number]
type TraceModel = TraceTurn['steps'][number]['models'][number]
type TraceTool = TraceTurn['steps'][number]['tools'][number]

function sampleTurns(): TraceTurn[] {
  const model: TraceModel = {
    kind: 'model',
    id: 'turn-1/step-1/model-1',
    name: 'provider/model',
    startSeq: 3,
    endSeq: 4,
    startAt: 1200,
    endAt: 1800,
    durationMs: 600,
    status: 'ok',
    attributes: { step: 1, provider: 'provider', model: 'model' },
  }
  const tool: TraceTool = {
    kind: 'tool',
    id: 'turn-1/step-1/tool-c1',
    name: 'read_file',
    callId: 'c1',
    startSeq: 4,
    endSeq: 5,
    startAt: 1500,
    endAt: 1700,
    durationMs: 200,
    status: 'ok',
    attributes: { callId: 'c1' },
  }
  const turn: TraceTurn = {
    kind: 'turn',
    id: 'turn-1',
    name: 'turn 1',
    turn: 1,
    startSeq: 0,
    endSeq: 6,
    startAt: 1000,
    endAt: 2000,
    durationMs: 1000,
    status: 'ok',
    attributes: { input: 'hi' },
    outcome: 'completed',
    toolCount: 1,
    modelCalls: 1,
    steps: [
      {
        kind: 'step',
        id: 'turn-1/step-1',
        name: 'step 1',
        step: 1,
        phase: 'gate',
        node: 'gate',
        startSeq: 2,
        endSeq: 5,
        startAt: 1100,
        endAt: 1900,
        durationMs: 800,
        status: 'ok',
        attributes: { step: 1 },
        models: [model],
        tools: [tool],
      },
    ],
  }
  return [turn]
}

test('traceViewState/flattenTrace/defaultSelection 对 trace 给出明确的视图状态与层级', () => {
  const turns = sampleTurns()
  const payload: TracePayload = { schemaVersion: 1, sessionId: 's', trace: turns }

  assert.equal(traceViewState(undefined, undefined), 'loading')
  assert.equal(traceViewState(undefined, 'load failed'), 'error')
  assert.equal(traceViewState({ schemaVersion: 1, sessionId: 's', trace: [] }, undefined), 'empty')
  assert.equal(traceViewState(payload, undefined), 'ready')

  const rows = flattenTrace(turns)
  assert.deepEqual(
    rows.map((row) => ({ kind: row.span.kind, depth: row.depth, label: row.label })),
    [
      { kind: 'turn', depth: 0, label: 'turn 1' },
      { kind: 'step', depth: 1, label: 'step 1 · gate · gate' },
      { kind: 'model', depth: 2, label: 'provider/model' },
      { kind: 'tool', depth: 2, label: 'read_file' },
    ],
  )

  const selected = defaultSelection(turns)
  assert.equal(selected?.id, 'turn-1/step-1')
  assert.equal(defaultSelection([]), undefined)
  assert.deepEqual(flattenTrace([]), [])

  assert.equal(timingOf(turns[0].steps[0]).kind, 'done')
  assert.equal(timingOf(turns[0].steps[0]).label, '800ms')

  const running = { ...turns[0].steps[0], status: 'running' as const, endSeq: undefined }
  const runningTiming = timingOf(running)
  assert.equal(runningTiming.kind, 'running')
  assert.match(runningTiming.label, /^开始/)
  assert.equal(/ms$/.test(runningTiming.label), false)
})
