/**
 * 状态机契约：输入编辑、发送、滚动跟随、流式消息、工具卡、审批应答、节点进度与错误。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialState, PAGE_LINES, reduce, reduceAll } from '../src/app.ts'
import type { KeyPress, TuiAction, TuiState } from '../src/app.ts'

/**
 * 造一个空状态。
 * @returns 80×24、deepseek/deepseek-chat 的初始状态。
 */
function base(): TuiState {
  return initialState({
    sessionId: 'sess-1',
    home: '/tmp/harness-home',
    cwd: '/tmp/project',
    provider: 'deepseek',
    model: 'deepseek-chat',
    mode: 'default',
    cols: 80,
    rows: 24,
  })
}

/**
 * 造一个按键动作。
 * @param name - 键名。
 * @param text - `char` 的正文。
 * @returns 动作。
 */
function key(name: KeyPress['name'], text?: string): TuiAction {
  return { type: 'key', key: text === undefined ? { name } : { name, text } }
}

/**
 * 连续输入一段可打印文本。
 * @param state - 起始状态。
 * @param text - 要输入的正文。
 * @returns 输入后的状态。
 */
function typeText(state: TuiState, text: string): TuiState {
  return reduceAll(state, [...text].map((char) => key('char', char))).state
}

test('输入编辑：字符追加、Backspace 退格、Esc 清空', () => {
  let state = typeText(base(), 'hi there')
  assert.equal(state.input, 'hi there')

  state = reduce(state, key('backspace')).state
  assert.equal(state.input, 'hi ther')

  state = reduce(state, key('escape')).state
  assert.equal(state.input, '')

  // 空输入上的退格与 Esc 不改变状态对象。
  assert.equal(reduce(state, key('backspace')).state, state)
  assert.equal(reduce(state, key('escape')).state, state)
})

test('Enter 发送：生成 user 条目、清空输入、进入 busy 并返回 send effect', () => {
  const typed = typeText(base(), 'hello')
  const result = reduce(typed, key('enter'))
  assert.deepEqual(result.effect, { type: 'send', text: 'hello' })
  assert.equal(result.state.busy, true)
  assert.equal(result.state.input, '')
  assert.deepEqual(
    result.state.entries.map((entry) => entry.kind === 'user' ? entry.text : entry.kind),
    ['hello'],
  )

  // 空输入不发送，也不产生 effect。
  const empty = reduce(result.state, key('enter'))
  assert.equal(empty.effect, undefined)
  assert.equal(empty.state, result.state)
})

test('busy 时 Enter 不发送，只给一条提示', () => {
  const busy = reduce(typeText(base(), 'first'), key('enter')).state
  const typed = typeText(busy, 'second')
  const result = reduce(typed, key('enter'))
  assert.equal(result.effect, undefined)
  assert.equal(result.state.input, 'second')
  const notice = result.state.entries[result.state.entries.length - 1]
  assert.equal(notice?.kind, 'notice')
  assert.match(notice?.kind === 'notice' ? notice.text : '', /still running/)
})

test('流式正文：delta 累积到同一条 assistant，落盘消息校正并结束流式', () => {
  let { state } = reduceAll(base(), [
    { type: 'delta', text: 'hel' },
    { type: 'delta', text: 'lo' },
  ])
  assert.equal(state.busy, true)
  assert.equal(state.entries.length, 1)
  const streaming = state.entries[0]
  assert.ok(streaming?.kind === 'assistant')
  assert.equal(streaming.text, 'hello')
  assert.equal(streaming.streaming, true)

  state = reduce(state, { type: 'message', text: 'hello' }).state
  const settled = state.entries[0]
  assert.ok(settled?.kind === 'assistant')
  assert.equal(settled.streaming, false)

  // 下一次模型的 delta 开一条新的 assistant，而不是接到上一条后面。
  state = reduce(state, { type: 'delta', text: 'again' }).state
  assert.equal(state.entries.length, 2)
  assert.ok(state.entries[1]?.kind === 'assistant')
})

test('工具卡：message 里的调用建 running 卡片，tool/result 按 callId 更新', () => {
  const withTool = reduce(base(), {
    type: 'message',
    text: '',
    toolCalls: [{ callId: 'c1', name: 'run_command', arguments: '{"command":"ls"}' }],
  }).state
  const card = withTool.entries[0]
  assert.ok(card?.kind === 'tool')
  assert.equal(card.name, 'run_command')
  assert.equal(card.status, 'running')

  const failed = reduce(withTool, { type: 'tool-result', callId: 'c1', content: 'boom', isError: true }).state
  const updated = failed.entries[0]
  assert.ok(updated?.kind === 'tool')
  assert.equal(updated.status, 'error')
  assert.equal(updated.result, 'boom')

  // 未知 callId 不新增卡片。
  assert.equal(reduce(failed, { type: 'tool-result', callId: 'nope', content: 'x', isError: false }).state, failed)
})

test('滚动：PgUp 暂停跟随，PgDn 到底恢复跟随，流式不打断上滚', () => {
  let state = base()
  state = reduce(state, key('pageup')).state
  assert.equal(state.follow, false)
  assert.equal(state.scroll, PAGE_LINES)

  // 上滚期间来 delta，跟随状态与位置保持。
  state = reduce(state, { type: 'delta', text: 'x' }).state
  assert.equal(state.follow, false)
  assert.equal(state.scroll, PAGE_LINES)

  state = reduce(state, key('pagedown')).state
  assert.equal(state.scroll, 0)
  assert.equal(state.follow, true)

  state = reduce(state, key('up')).state
  assert.equal(state.scroll, 1)
  state = reduce(state, key('down')).state
  assert.equal(state.follow, true)
})

test('审批：请求进入 busy，y/n/Enter 应答并带请求 id，其它键忽略', () => {
  const pending = reduce(base(), {
    type: 'approval-request',
    request: { id: 'a1', command: 'rm -rf build', cwd: '/tmp/project' },
  }).state
  assert.equal(pending.busy, true)
  assert.equal(pending.approval?.command, 'rm -rf build')

  // 审批期间普通字符不进入输入行。
  const ignored = reduce(pending, key('char', 'x'))
  assert.equal(ignored.state.input, '')
  assert.equal(ignored.effect, undefined)

  const allowed = reduce(pending, key('char', 'y'))
  assert.deepEqual(allowed.effect, { type: 'approval', id: 'a1', allow: true })
  assert.equal(allowed.state.approval, undefined)

  const denied = reduce(pending, key('char', 'n'))
  assert.deepEqual(denied.effect, { type: 'approval', id: 'a1', allow: false })

  const enterDenies = reduce(pending, key('enter'))
  assert.deepEqual(enterDenies.effect, { type: 'approval', id: 'a1', allow: false })
})

test('Ctrl-C：busy 时取消并留下提示，空闲时退出；审批中先拒绝', () => {
  const busy = reduce(typeText(base(), 'go'), key('enter')).state
  const cancelled = reduce(busy, key('ctrl-c'))
  assert.deepEqual(cancelled.effect, { type: 'cancel' })
  assert.equal(cancelled.state.busy, true)
  const last = cancelled.state.entries[cancelled.state.entries.length - 1]
  assert.ok(last?.kind === 'notice')
  assert.match(last.text, /cancelled/)

  const idle = base()
  const exited = reduce(idle, key('ctrl-c'))
  assert.deepEqual(exited.effect, { type: 'exit' })
  assert.equal(exited.state.exiting, true)

  const pending = reduce(base(), {
    type: 'approval-request',
    request: { id: 'a2', command: 'make', cwd: '/tmp/project' },
  }).state
  const deniedThenCancel = reduce(pending, key('ctrl-c'))
  assert.deepEqual(deniedThenCancel.effect, { type: 'cancel' })
  assert.equal(deniedThenCancel.state.approval, undefined)
})

test('q：空输入且空闲才退出，否则进入输入行', () => {
  const idle = base()
  assert.deepEqual(reduce(idle, key('char', 'q')).effect, { type: 'exit' })

  const typed = typeText(base(), 'a')
  const inserted = reduce(typed, key('char', 'q'))
  assert.equal(inserted.state.input, 'aq')
  assert.equal(inserted.effect, undefined)

  const busy = reduce(typeText(base(), 'go'), key('enter')).state
  const insertedWhileBusy = reduce(reduce(busy, key('escape')).state, key('char', 'q'))
  assert.equal(insertedWhileBusy.state.input, 'q')
  assert.equal(insertedWhileBusy.effect, undefined)
})

test('错误与 done：error 收口流式，done 解除 busy', () => {
  let state = reduce(base(), { type: 'delta', text: 'partial' }).state
  state = reduce(state, { type: 'error', message: 'provider down' }).state
  const entry = state.entries[state.entries.length - 1]
  assert.ok(entry?.kind === 'notice')
  assert.match(entry.text, /provider down/)
  const assistant = state.entries[0]
  assert.ok(assistant?.kind === 'assistant')
  assert.equal(assistant.streaming, false)
  assert.equal(state.busy, true)

  state = reduce(state, { type: 'done' }).state
  assert.equal(state.busy, false)
  assert.equal(state.approval, undefined)
})

test('节点进度：step/start 更新节点与步号，done 保留，发送新消息清空', () => {
  let state = base()
  assert.equal(state.step, 0)
  assert.equal(state.node, undefined)

  state = reduce(state, { type: 'step-start', index: 1, phase: 'think', node: 'plan' }).state
  assert.equal(state.step, 1)
  assert.equal(state.phase, 'think')
  assert.equal(state.node, 'plan')

  state = reduce(state, { type: 'step-start', index: 2, phase: 'react', node: 'execute' }).state
  assert.equal(state.step, 2)
  assert.equal(state.node, 'execute')

  // 新 step 没带节点事实：旧节点被清掉，不把过期节点显示成当前节点。
  state = reduce(state, { type: 'step-start', index: 3 }).state
  assert.equal(state.step, 3)
  assert.equal(state.phase, undefined)
  assert.equal(state.node, undefined)

  // 一轮结束保留最终计数。
  const done = reduce({ ...state, busy: true }, { type: 'done' }).state
  assert.equal(done.busy, false)
  assert.equal(done.step, 3)

  // 坏日志没有 index：按已收到的 step/start 数递增。
  state = reduce(done, { type: 'step-start', phase: 'react', node: 'work' }).state
  assert.equal(state.step, 4)
  assert.equal(state.node, 'work')

  // 发送新消息清空上一轮进度，避免新一轮在第一个 step/start 前显示旧节点。
  const sent = reduce(typeText(state, 'again'), key('enter')).state
  assert.equal(sent.step, 0)
  assert.equal(sent.phase, undefined)
  assert.equal(sent.node, undefined)
  assert.equal(sent.busy, true)
})

test('resize 更新尺寸；退出后除 resize 外的动作被忽略', () => {
  let state = reduce(base(), { type: 'resize', cols: 100, rows: 30 }).state
  assert.equal(state.cols, 100)
  assert.equal(state.rows, 30)

  state = reduce(state, key('char', 'q')).state
  assert.equal(state.exiting, true)
  assert.equal(reduce(state, key('char', 'x')).state, state)
  assert.equal(reduce(state, { type: 'resize', cols: 120, rows: 40 }).state.cols, 120)
})
