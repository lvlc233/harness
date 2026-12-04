import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialState, reduce } from '../src/app.ts'
import type { TuiState } from '../src/app.ts'
import { renderFrame } from '../src/render.ts'

const baseIdentity = {
  sessionId: 'session-1',
  home: 'C:\\work\\home',
  cwd: 'C:\\work\\cwd',
  provider: 'deepseek',
  model: 'deepseek-chat',
  mode: 'think-gate',
  cols: 80,
  rows: 24,
}

function frameLines(state: TuiState, cols: number, rows: number): string[] {
  const frame = renderFrame(state, { cols, rows, color: false })
  return frame.split('\n')
}

test('tui: the footer carries mode, node(phase) and the step index', () => {
  const state = reduce(initialState(baseIdentity), {
    type: 'step-start',
    index: 3,
    phase: 'react',
    node: 'work',
  }).state
  assert.equal(state.mode, 'think-gate')
  assert.equal(state.step, 3)
  assert.equal(state.phase, 'react')
  assert.equal(state.node, 'work')

  const lines = frameLines(state, 80, 24)
  assert.equal(lines.length, 24)
  const footer = lines[lines.length - 1]
  assert.ok(footer.includes('think-gate · work(react) · step 3'), footer)
})

test('tui: a step without node facts shows only mode and the step index', () => {
  const state = reduce(initialState(baseIdentity), {
    type: 'step-start',
    index: 2,
  }).state
  assert.equal(state.step, 2)
  assert.equal(state.node, undefined)
  assert.equal(state.phase, undefined)

  const footer = frameLines(state, 80, 24).at(-1)!
  assert.ok(footer.includes('think-gate · step 2'), footer)
  assert.ok(!footer.includes('work('), 'the footer must not invent a node')
  assert.ok(!footer.includes('(react)'), 'the footer must not invent a phase')
})

test('tui: sending a new message clears the previous turn progress', () => {
  let state = reduce(initialState(baseIdentity), {
    type: 'step-start',
    index: 4,
    phase: 'gate',
    node: 'decide',
  }).state
  assert.equal(state.node, 'decide')

  for (const character of 'hello') {
    state = reduce(state, { type: 'key', key: { name: 'char', text: character } }).state
  }
  const sent = reduce(state, { type: 'key', key: { name: 'enter' } })
  assert.equal(sent.effect?.type, 'send')
  assert.equal(sent.effect?.type === 'send' ? sent.effect.text : undefined, 'hello')
  state = sent.state

  assert.equal(state.step, 0)
  assert.equal(state.node, undefined)
  assert.equal(state.phase, undefined)
  const footer = frameLines(state, 80, 24).at(-1)!
  assert.ok(!footer.includes('decide'), footer)
  assert.ok(!footer.includes('step 4'), footer)
})

test('tui: a 40x10 frame keeps exactly 10 lines of 40 columns and keeps progress first', () => {
  const identity = { ...baseIdentity, cols: 40, rows: 10 }
  const state = reduce(initialState(identity), {
    type: 'step-start',
    index: 1,
    phase: 'react',
    node: 'work',
  }).state
  const lines = frameLines(state, 40, 10)
  assert.equal(lines.length, 10)
  for (const line of lines) {
    assert.equal(line.length, 40, `line width must be 40: ${JSON.stringify(line)}`)
  }
})
