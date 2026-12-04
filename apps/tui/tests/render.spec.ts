/**
 * 渲染契约：帧尺寸、header/footer、折行、工具卡截断、审批行、滚动窗口与节点进度。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialState, reduce } from '../src/app.ts'
import type { TuiState } from '../src/app.ts'
import { renderFrame, TOOL_RESULT_LINES } from '../src/render.ts'

/**
 * 造一个带若干条目的状态。
 * @param entries - 要依次应用的动作。
 * @param mode - agent 模式名，默认 `default`。
 * @returns 80×24 的初始状态应用动作后的结果。
 */
function stateWith(entries: Parameters<typeof reduce>[1][], mode = 'default'): TuiState {
  let state = initialState({
    sessionId: 'sess-1',
    home: '/tmp/harness-home',
    cwd: '/tmp/project',
    provider: 'deepseek',
    model: 'deepseek-chat',
    mode,
    cols: 80,
    rows: 24,
  })
  for (const action of entries) state = reduce(state, action).state
  return state
}

/**
 * 按行拆帧。
 * @param frame - 渲染结果。
 * @returns 每行的码点数组。
 */
function rowsOf(frame: string): string[][] {
  return frame.split('\n').map((line) => [...line])
}

const SIZE = { cols: 40, rows: 14, color: false }

test('帧尺寸：正好 rows 行、每行 cols 个码点', () => {
  const frame = renderFrame(stateWith([]), SIZE)
  const rows = rowsOf(frame)
  assert.equal(rows.length, SIZE.rows)
  for (const row of rows) assert.equal(row.length, SIZE.cols)
})

test('header 与 footer：会话、模型、模式与按键提示', () => {
  const frame = renderFrame(stateWith([]), { cols: 120, rows: 14, color: false })
  assert.match(frame, /session sess-1/)
  assert.match(frame, /deepseek\/deepseek-chat/)
  assert.match(frame, /mode default/)
  assert.match(frame, /Enter send/)
  assert.match(frame, /Ctrl-C/)
})

test('空状态给出一条提示而不是空白屏', () => {
  const frame = renderFrame(stateWith([]), { cols: 80, rows: 14, color: false })
  assert.match(frame, /no messages yet/)
})

test('长行按 cols 折行，续行不破坏 header/footer', () => {
  const long = 'x'.repeat(90)
  const frame = renderFrame(stateWith([{ type: 'delta', text: long }]), SIZE)
  const rows = rowsOf(frame)
  for (const row of rows) assert.equal(row.length, SIZE.cols)
  // 90 个字符 + 'assistant: ' 前缀折成多行，都落在对话区。
  assert.match(frame, /assistant: x/)
  assert.match(frame, /xxxxxxxxxx/)
  assert.match(frame, /Enter send/)
})

test('工具卡：结果最多 TOOL_RESULT_LINES 行再加一行统计', () => {
  const result = Array.from({ length: 20 }, (_, index) => `line-${index + 1}`).join('\n')
  let state = stateWith([
    {
      type: 'message',
      text: '',
      toolCalls: [{ callId: 'c1', name: 'run_command', arguments: '{"command":"seq 20"}' }],
    },
  ])
  state = reduce(state, { type: 'tool-result', callId: 'c1', content: result, isError: false }).state
  const frame = renderFrame(state, { cols: 100, rows: 30, color: false })
  assert.match(frame, /\[tool\] run_command  ok/)
  assert.match(frame, /\| line-1/)
  assert.match(frame, /\| line-6/)
  assert.doesNotMatch(frame, /\| line-7/)
  assert.match(frame, new RegExp(`\\(\\+${20 - TOOL_RESULT_LINES} lines\\)`))
})

test('工具卡显示失败状态与参数', () => {
  let state = stateWith([
    {
      type: 'message',
      text: '',
      toolCalls: [{ callId: 'c1', name: 'run_command', arguments: '{"command":"false"}' }],
    },
  ])
  state = reduce(state, { type: 'tool-result', callId: 'c1', content: 'exit 1', isError: true }).state
  const frame = renderFrame(state, { cols: 100, rows: 24, color: false })
  assert.match(frame, /\[tool\] run_command  error/)
  assert.match(frame, /command/)
  assert.match(frame, /\| exit 1/)
})

test('审批行同时给出命令与 y/N 提示', () => {
  const state = stateWith([
    { type: 'approval-request', request: { id: 'a1', command: 'rm -rf build', cwd: '/tmp/project' } },
  ])
  const frame = renderFrame(state, { cols: 80, rows: 14, color: false })
  assert.match(frame, /approve\? rm -rf build/)
  assert.match(frame, /\[y\/N\]/)
  assert.match(frame, /y allow/)
})

test('上滚后 footer 标出滚动位置，滚到底恢复跟随', () => {
  let state = stateWith(Array.from({ length: 20 }, (_, index) => ({
    type: 'notice' as const,
    text: `notice-${index + 1}`,
  })))
  state = reduce(state, { type: 'key', key: { name: 'pageup' } }).state
  const scrolled = renderFrame(state, { cols: 80, rows: 14, color: false })
  assert.match(scrolled, /scrolled ↑10/)
  assert.match(scrolled, /notice-/)

  state = reduce(state, { type: 'key', key: { name: 'pagedown' } }).state
  const following = renderFrame(state, { cols: 80, rows: 14, color: false })
  assert.doesNotMatch(following, /scrolled/)
})

test('流式 assistant 带光标块，落盘后消失', () => {
  let state = stateWith([{ type: 'delta', text: 'partial' }])
  assert.match(renderFrame(state, { cols: 80, rows: 14, color: false }), /▍/)
  state = reduce(state, { type: 'message', text: 'partial' }).state
  assert.doesNotMatch(renderFrame(state, { cols: 80, rows: 14, color: false }), /▍/)
})

test('footer 显示模式 · 节点(phase) · step N，没有节点信息时不显示假占位', () => {
  // 还没跑过：footer 没有 progress 段，也没有 step 字样。
  const idle = stateWith([], 'plan-execute')
  const idleFrame = renderFrame(idle, { cols: 120, rows: 14, color: false })
  assert.doesNotMatch(idleFrame, /step \d/)
  assert.match(idleFrame, /mode plan-execute/)

  const running = stateWith([
    { type: 'step-start', index: 1, phase: 'think', node: 'plan' },
    { type: 'step-start', index: 2, phase: 'react', node: 'execute' },
  ], 'plan-execute')
  const runningFrame = renderFrame(running, { cols: 120, rows: 14, color: false })
  assert.match(runningFrame, /plan-execute · execute\(react\) · step 2/)

  // 有步号但没有节点事实：只显示模式与步号，不补括号或占位节点。
  const noNode = stateWith([
    { type: 'step-start', index: 1, phase: 'think', node: 'plan' },
    { type: 'step-start', index: 2 },
  ], 'plan-execute')
  const noNodeFrame = renderFrame(noNode, { cols: 120, rows: 14, color: false })
  assert.match(noNodeFrame, /plan-execute · step 2/)
  assert.doesNotMatch(noNodeFrame, /plan-execute · plan/)
  assert.doesNotMatch(noNodeFrame, /\(undefined\)|\(null\)|\(\?\)/)
})

test('带节点进度的窄终端：帧仍是 cols×rows，进度先于按键提示保留', () => {
  const state = stateWith([
    { type: 'step-start', index: 3, phase: 'react', node: 'execute' },
  ], 'plan-execute')
  const size = { cols: 20, rows: 8, color: false }
  const rows = rowsOf(renderFrame(state, size))
  assert.equal(rows.length, size.rows)
  for (const row of rows) assert.equal(row.length, size.cols)
  // 窄到放不下提示时，进度段仍然留下可辨认的前缀，布局不被撑破。
  assert.match(renderFrame(state, { cols: 20, rows: 8, color: false }), /ready {2}· {2}plan/)
})

test('color 打开时带 ANSI，关掉时没有转义字符', () => {
  const state = stateWith([{ type: 'delta', text: 'hi' }])
  assert.match(renderFrame(state, { cols: 80, rows: 14 }), /\x1b\[/)
  assert.doesNotMatch(renderFrame(state, { cols: 80, rows: 14, color: false }), /\x1b\[/)
})
