/**
 * TUI 模式展示的验收测试：header 显示 mode id，帧里不出现节点/阶段旧词。
 *
 * 模式只暴露 id；TUI 不再显示构成节点或阶段（旧设计已整体删除）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialState, reduce } from '../src/app.ts'
import type { TuiState } from '../src/app.ts'
import { renderFrame } from '../src/render.ts'

const identity = {
  sessionId: 'session-1',
  home: 'C:\\work\\home',
  cwd: 'C:\\work\\cwd',
  provider: 'deepseek',
  model: 'deepseek-chat',
  mode: 'plan-execute',
  cols: 80,
  rows: 24,
}

/**
 * 按行拆帧。
 * @param state - 要渲染的状态。
 * @param cols - 列数。
 * @param rows - 行数。
 * @returns 每行文本。
 */
function frameLines(state: TuiState, cols: number, rows: number): string[] {
  return renderFrame(state, { cols, rows, color: false }).split('\n')
}

test('tui: the header carries the mode id and the footer carries the step index', () => {
  const state = reduce(initialState(identity), { type: 'step-start', index: 3 }).state
  assert.equal(state.mode, 'plan-execute')
  assert.equal(state.step, 3)

  const lines = frameLines(state, 80, 24)
  assert.equal(lines.length, 24)
  assert.ok(lines[0]?.includes('session session-1'), lines[0])
  assert.ok(lines[0]?.includes('mode plan-execute'), lines[0])
  const footer = lines[lines.length - 1]
  assert.ok(footer?.includes('step 3'), footer)
})

test('tui: a fresh turn shows the mode id but no step before step/start', () => {
  const state = reduce(initialState(identity), { type: 'done' }).state
  assert.equal(state.step, 0)
  const frame = renderFrame(state, { cols: 80, rows: 24, color: false })
  assert.match(frame, /mode plan-execute/)
  assert.doesNotMatch(frame, /step \d/)
})

test('tui: sending a new message clears the previous turn progress', () => {
  let state = reduce(initialState(identity), { type: 'step-start', index: 4 }).state
  assert.equal(state.step, 4)

  for (const character of 'hello') {
    state = reduce(state, { type: 'key', key: { name: 'char', text: character } }).state
  }
  const sent = reduce(state, { type: 'key', key: { name: 'enter' } })
  assert.equal(sent.effect?.type, 'send')
  assert.equal(sent.effect?.type === 'send' ? sent.effect.text : undefined, 'hello')
  state = sent.state

  assert.equal(state.step, 0)
  const footer = frameLines(state, 80, 24).at(-1)!
  assert.ok(!footer.includes('step 4'), footer)
})

test('tui: a 40x10 frame keeps exactly 10 lines of 40 columns', () => {
  const small = { ...identity, cols: 40, rows: 10 }
  const state = reduce(initialState(small), { type: 'step-start', index: 1 }).state
  const lines = frameLines(state, 40, 10)
  assert.equal(lines.length, 10)
  for (const line of lines) {
    assert.equal(line.length, 40, `line width must be 40: ${JSON.stringify(line)}`)
  }
})

test('tui: the frame never shows node or phase vocabulary', () => {
  const state = reduce(initialState(identity), { type: 'step-start', index: 2 }).state
  const frame = renderFrame(state, { cols: 120, rows: 24, color: false })
  assert.doesNotMatch(frame, /node|phase|skeleton|preset/)
})
