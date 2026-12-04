import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ChatRequest, ProviderFactory, StreamEvent } from '@new-harness/llm'
import type { RecordEvent } from '@new-harness/record'
import { buildTrace, readTrace } from '@new-harness/session-trace'
import type { StepTrace } from '@new-harness/session-trace'

const THINK_GATE_PRESET = [
  '---',
  'description: gate then work',
  'skeleton:',
  '  - id: gate',
  '    gate:',
  '      prompt: Decide whether the task needs work.',
  '      routes:',
  '        act: work',
  '        answer: done',
  '  - id: work',
  '    react: {}',
  '  - id: done',
  '    stop: {}',
  '---',
  'Follow the gate decision.',
  '',
].join('\n')

function scriptedProvider(replies: string[], requests: ChatRequest[]): ProviderFactory {
  let call = 0
  return () => ({
    async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
      requests.push(request)
      const reply = replies[call]
      call += 1
      assert.notEqual(reply, undefined, 'scripted provider ran out of replies')
      yield { type: 'text-delta', text: reply }
      yield { type: 'done', finishReason: 'stop', usage: { inputTokens: call, outputTokens: call } }
    },
  })
}

function minimalOptions(cwd: string, home: string, preset: string, llmFactory: ProviderFactory) {
  return {
    cwd,
    home,
    preset,
    llmFactory,
    mcp: false,
    lsp: false,
    plugins: false,
    subagents: false,
    team: false,
    schedule: false,
    feedback: false,
    goal: false,
    memory: false,
    sessionTools: false,
    skills: false,
    environment: false,
  }
}

function pairs(steps: readonly StepTrace[]): Array<[string | undefined, string | undefined]> {
  return steps.map((step) => [step.phase, step.node])
}

function assertStepsComeFromStepStartEvents(events: readonly RecordEvent[], steps: readonly StepTrace[]): void {
  for (const step of steps) {
    const opening = events.find((event) => event.seq === step.startSeq)
    assert.ok(opening, `step ${step.step} should point at a real event`)
    assert.equal(opening!.type, 'step/start')
    const data = opening!.data as { phase?: string; node?: string }
    assert.equal(step.phase, data.phase)
    assert.equal(step.node, data.node)
  }
}

test('trace: think-gate phase/node comes from the real step/start events', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-trace-think-gate-'))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  let harness: Harness | undefined
  try {
    await mkdir(join(home, 'presets'), { recursive: true })
    await mkdir(cwd, { recursive: true })
    await writeFile(join(home, 'presets', 'think-gate.md'), THINK_GATE_PRESET)
    const requests: ChatRequest[] = []
    harness = await createHarness(minimalOptions(cwd, home, 'think-gate', scriptedProvider(['act', 'work is done'], requests)))

    await harness.agent.send({ content: 'please do the work' })
    await harness.agent.whenIdle()

    const events = harness.record.events()
    const rawSteps = events
      .filter((event) => event.type === 'step/start')
      .map((event) => {
        const data = event.data as { phase?: string; node?: string }
        return [data.phase, data.node]
      })
    assert.deepEqual(rawSteps, [['gate', 'gate'], ['react', 'work']])

    const turns = buildTrace(events)
    assert.equal(turns.length, 1)
    assert.deepEqual(pairs(turns[0].steps), [['gate', 'gate'], ['react', 'work']])
    assertStepsComeFromStepStartEvents(events, turns[0].steps)
    assert.equal(turns[0].steps.length, 2)
    assert.ok(turns[0].steps.every((step) => step.models.length === 1))

    const sessionId = harness.sessionId
    await harness.dispose()
    harness = undefined
    const saved = await readTrace(home, sessionId)
    assert.equal(saved.length, 1)
    assert.deepEqual(pairs(saved[0].steps), [['gate', 'gate'], ['react', 'work']])
  } finally {
    if (harness) await harness.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('trace: plan-execute projects plan/execute/summarize phases and node ids', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-trace-plan-'))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  let harness: Harness | undefined
  try {
    await mkdir(home, { recursive: true })
    await mkdir(cwd, { recursive: true })
    const requests: ChatRequest[] = []
    harness = await createHarness(minimalOptions(cwd, home, 'plan-execute', scriptedProvider([
      'plan: inspect the task',
      'execute: do the single step',
      'summarize: report done',
    ], requests)))

    await harness.agent.send({ content: 'plan and execute' })
    await harness.agent.whenIdle()

    const events = harness.record.events()
    const turns = buildTrace(events)
    assert.equal(turns.length, 1)
    assert.deepEqual(pairs(turns[0].steps), [
      ['think', 'plan'],
      ['react', 'execute'],
      ['think', 'summarize'],
    ])
    assertStepsComeFromStepStartEvents(events, turns[0].steps)
  } finally {
    if (harness) await harness.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('trace: legacy and step-less logs never fabricate a phase or a node', () => {
  const legacy = [
    { seq: 0, time: 1000, type: 'user/message', data: { content: 'hi' } },
    { seq: 1, time: 1100, type: 'assistant/message', data: { content: 'hello' } },
  ] as unknown as RecordEvent[]
  const legacyTurns = buildTrace(legacy)
  assert.equal(legacyTurns.length, 1)
  assert.equal(legacyTurns[0].steps.length, 1)
  const legacyStep = legacyTurns[0].steps[0]
  assert.equal(legacyStep.phase, undefined)
  assert.equal(legacyStep.node, undefined)
  assert.ok(!Object.hasOwn(legacyStep, 'phase'))
  assert.ok(!Object.hasOwn(legacyStep, 'node'))
  assert.equal(legacyStep.attributes.synthetic, true)

  const lifecycle = [
    { seq: 0, time: 2000, type: 'turn/start', data: { input: 'go' } },
    { seq: 1, time: 2010, type: 'user/message', data: { content: 'go' } },
    { seq: 2, time: 2020, type: 'assistant/message', data: { content: 'done' } },
    { seq: 3, time: 2030, type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
  ] as unknown as RecordEvent[]
  const implicitTurns = buildTrace(lifecycle)
  assert.equal(implicitTurns.length, 1)
  assert.equal(implicitTurns[0].steps.length, 1)
  const implicitStep = implicitTurns[0].steps[0]
  assert.equal(implicitStep.phase, undefined)
  assert.equal(implicitStep.node, undefined)
  assert.ok(!Object.hasOwn(implicitStep, 'phase'))
  assert.ok(!Object.hasOwn(implicitStep, 'node'))
  assert.equal(implicitStep.attributes.implicit, true)
})
