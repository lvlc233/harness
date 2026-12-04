import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { runCase, runFixtures } from '@new-harness/eval'

type CaseEvent = { seq: number; time: number; type: string; data: Record<string, unknown> }

interface Usage {
  inputTokens: number
  outputTokens: number
}

function buildEvents(): CaseEvent[] {
  const events: CaseEvent[] = []
  let seq = 0
  const push = (type: string, data: Record<string, unknown>): void => {
    events.push({ seq, time: 1000 + seq, type, data })
    seq += 1
  }
  const assistant = (content: string, usage: Usage, toolCalls?: Array<Record<string, unknown>>): void => {
    const data: Record<string, unknown> = { content, usage: { ...usage } }
    if (toolCalls) data.toolCalls = toolCalls
    push('assistant/message', data)
  }

  // Turn 1: gate -> work (one react step).
  push('turn/start', { input: 'first question', source: 'user' })
  push('user/message', { content: 'first question' })
  push('step/start', { index: 1, phase: 'gate', node: 'gate' })
  assistant('act', { inputTokens: 5, outputTokens: 2 })
  push('step/end', { index: 1, toolCalls: 0 })
  push('step/start', { index: 2, phase: 'react', node: 'work' })
  assistant('Done: first.', { inputTokens: 7, outputTokens: 3 })
  push('step/end', { index: 2, toolCalls: 0 })
  push('turn/end', { steps: 2, outcome: 'completed' })

  // Turn 2: gate -> work (tool call) -> work (final reply).
  push('turn/start', { input: 'second question', source: 'user' })
  push('user/message', { content: 'second question' })
  push('step/start', { index: 1, phase: 'gate', node: 'gate' })
  assistant('act', { inputTokens: 11, outputTokens: 4 })
  push('step/end', { index: 1, toolCalls: 0 })
  push('step/start', { index: 2, phase: 'react', node: 'work' })
  assistant('', { inputTokens: 13, outputTokens: 5 }, [{
    callId: 'call-note',
    name: 'read_note',
    arguments: '{"name":"agenda"}',
  }])
  push('tool/result', { callId: 'call-note', content: 'note body', isError: false })
  push('step/end', { index: 2, toolCalls: 1 })
  push('step/start', { index: 3, phase: 'react', node: 'work' })
  assistant('Done: second.', { inputTokens: 17, outputTokens: 6 })
  push('step/end', { index: 3, toolCalls: 0 })
  push('turn/end', { steps: 3, outcome: 'completed' })

  return events
}

const PRESET = [
  '---',
  'description: two-turn gate then work',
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

const CORRECT_EXPECT = {
  turns: 2,
  tools: ['read_note'],
  replies: ['Done: first.', 'Done: second.'],
  steps: [
    [
      { phase: 'gate', node: 'gate' },
      { phase: 'react', node: 'work' },
    ],
    [
      { phase: 'gate', node: 'gate' },
      { phase: 'react', node: 'work' },
      { phase: 'react', node: 'work' },
    ],
  ],
  usage: [
    { node: 'gate', inputTokens: 16, outputTokens: 6 },
    { node: 'work', inputTokens: 37, outputTokens: 14 },
  ],
}

async function writeCase(
  dir: string,
  events: CaseEvent[],
  expect: Record<string, unknown>,
  name: string,
): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.jsonl'), events.map((event) => JSON.stringify(event)).join('\n') + '\n')
  await writeFile(join(dir, 'case.json'), JSON.stringify({
    name,
    preset: 'two-turn',
    expect,
  }, null, 2) + '\n')
}

test('eval: per-turn step grouping, replies, tools and per-node usage pass on a correct case', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-eval-correct-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const caseDir = join(root, 'fixtures', 'correct')
  try {
    await mkdir(join(home, 'presets'), { recursive: true })
    await mkdir(workspace, { recursive: true })
    await writeFile(join(home, 'presets', 'two-turn.md'), PRESET)
    await writeCase(caseDir, buildEvents(), CORRECT_EXPECT, 'correct-two-turn')

    const result = await runCase(caseDir, { home, cwd: workspace })
    assert.equal(result.ok, true, result.failures.join('\n'))
    assert.deepEqual(result.failures, [])
    assert.equal(result.produced?.turns, 2)
    assert.deepEqual(result.produced?.replies, ['Done: first.', 'Done: second.'])
    assert.deepEqual(result.produced?.tools, ['read_note'])
    assert.deepEqual(result.produced?.steps.map((group) => group.map((step) => ({ phase: step.phase, node: step.node }))), CORRECT_EXPECT.steps)
    assert.deepEqual(result.produced?.steps.map((group) => ({
      inputTokens: group.reduce((total, step) => total + (step.inputTokens ?? 0), 0),
      outputTokens: group.reduce((total, step) => total + (step.outputTokens ?? 0), 0),
    })), [
      { inputTokens: 12, outputTokens: 5 },
      { inputTokens: 41, outputTokens: 15 },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('eval: the same flattened step sequence under the wrong turn grouping fails with indices', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-eval-grouping-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const caseDir = join(root, 'fixtures', 'wrong-grouping')
  try {
    await mkdir(join(home, 'presets'), { recursive: true })
    await mkdir(workspace, { recursive: true })
    await writeFile(join(home, 'presets', 'two-turn.md'), PRESET)

    const wrongSteps = [
      [
        { phase: 'gate', node: 'gate' },
        { phase: 'react', node: 'work' },
        { phase: 'gate', node: 'gate' },
      ],
      [
        { phase: 'react', node: 'work' },
        { phase: 'react', node: 'work' },
      ],
    ]
    assert.deepEqual(
      CORRECT_EXPECT.steps.flat().map((step) => `${step.phase}/${step.node}`),
      wrongSteps.flat().map((step) => `${step.phase}/${step.node}`),
      'the broken grouping must keep the flattened sequence identical',
    )
    await writeCase(caseDir, buildEvents(), { ...CORRECT_EXPECT, steps: wrongSteps }, 'wrong-grouping')

    const result = await runCase(caseDir, { home, cwd: workspace })
    assert.equal(result.ok, false)
    const failures = result.failures.join('\n')
    assert.match(failures, /expect\.steps/)
    assert.match(failures, /expect\.steps\[turn \d+\]/)
    assert.match(failures, /\[turn \d+\]\[\d+\]/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('eval: a wrong per-node usage total fails on the expected node and token field', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-eval-usage-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const caseDir = join(root, 'fixtures', 'wrong-usage')
  try {
    await mkdir(join(home, 'presets'), { recursive: true })
    await mkdir(workspace, { recursive: true })
    await writeFile(join(home, 'presets', 'two-turn.md'), PRESET)
    await writeCase(caseDir, buildEvents(), {
      ...CORRECT_EXPECT,
      usage: [
        { node: 'gate', inputTokens: 999, outputTokens: 6 },
        { node: 'work', inputTokens: 37, outputTokens: 14 },
      ],
    }, 'wrong-usage')

    const result = await runCase(caseDir, { home, cwd: workspace })
    assert.equal(result.ok, false)
    const failure = result.failures.find((entry) => entry.includes('expect.usage')) ?? ''
    assert.ok(failure.length > 0, result.failures.join('\n'))
    assert.ok(failure.includes('gate'), failure)
    assert.ok(failure.includes('inputTokens'), failure)
    assert.ok(failure.includes('999'), failure)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('eval: usage naming a node that never ran fails with the node name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-eval-node-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const caseDir = join(root, 'fixtures', 'unknown-node')
  try {
    await mkdir(join(home, 'presets'), { recursive: true })
    await mkdir(workspace, { recursive: true })
    await writeFile(join(home, 'presets', 'two-turn.md'), PRESET)
    await writeCase(caseDir, buildEvents(), {
      ...CORRECT_EXPECT,
      usage: [
        { node: 'gate', inputTokens: 16, outputTokens: 6 },
        { node: 'ghost-node', inputTokens: 1, outputTokens: 1 },
      ],
    }, 'unknown-node')

    const result = await runCase(caseDir, { home, cwd: workspace })
    assert.equal(result.ok, false)
    const failure = result.failures.find((entry) => entry.includes('expect.usage')) ?? ''
    assert.ok(failure.length > 0, result.failures.join('\n'))
    assert.ok(failure.includes('ghost-node'), failure)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('eval: runFixtures mixes passing and failing cases instead of stopping at the first failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-eval-fixtures-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const fixtures = join(root, 'fixtures')
  try {
    await mkdir(join(home, 'presets'), { recursive: true })
    await mkdir(workspace, { recursive: true })
    await writeFile(join(home, 'presets', 'two-turn.md'), PRESET)
    await writeCase(join(fixtures, 'correct'), buildEvents(), CORRECT_EXPECT, 'correct')
    await writeCase(join(fixtures, 'wrong-grouping'), buildEvents(), {
      ...CORRECT_EXPECT,
      steps: [
        [
          { phase: 'gate', node: 'gate' },
          { phase: 'react', node: 'work' },
          { phase: 'gate', node: 'gate' },
        ],
        [
          { phase: 'react', node: 'work' },
          { phase: 'react', node: 'work' },
        ],
      ],
    }, 'wrong-grouping')

    const report = await runFixtures(fixtures, { home, cwd: workspace })
    assert.equal(report.ok, false)
    assert.equal(report.cases.length, 2)
    const byName = new Map(report.cases.map((entry) => [basename(entry.dir), entry]))
    assert.equal(byName.get('correct')?.ok, true, byName.get('correct')?.failures.join('\n'))
    assert.equal(byName.get('wrong-grouping')?.ok, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
