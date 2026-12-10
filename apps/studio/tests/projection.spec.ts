/**
 * 文件投影纯函数的契约测试：只喂 run 快照与表面状态，断言 open/close/reuse 动作。
 *
 * 场景：文件工具触发、run 结束自动收、钉住不收、手动打开不收、钉住复用。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatItem } from '@new-harness/client-ui-core/types'
import {
  INITIAL_PROJECTION,
  RUN_CLOSE_DELAY_MS,
  projectSurface,
  setPinned,
  type OpenSurface,
  type ProjectionInput,
  type ProjectionState,
} from '../src/runtime/projection.ts'

/** 一条文件类工具卡：工具名用仓库真实的 `read_file`，参数带工作区路径。 */
function readFile(path: string): ChatItem {
  return {
    kind: 'tool',
    id: `tool-${path}`,
    ts: 1,
    tool: {
      id: `tool-${path}`,
      kind: 'mcp',
      label: 'read_file',
      status: 'done',
      startedAt: 1,
      input: JSON.stringify({ path }),
    },
  }
}

/** 一个打开的 files 表面。 */
function filesSurface(path: string): OpenSurface {
  return { id: 'files', params: { path } }
}

/** 一次投影输入；只写用例关心的字段。 */
function input(overrides: Partial<ProjectionInput> & Pick<ProjectionInput, 'status' | 'now'>): ProjectionInput {
  return {
    sessionId: 's1',
    runId: 'r1',
    messages: [],
    surface: null,
    ...overrides,
  }
}

/** 先让投影登记会话与运行（真实界面里工具调用总在会话出现之后到达）。 */
function registered(now = 1000): ProjectionState {
  return projectSurface(INITIAL_PROJECTION, input({ status: 'running', now })).state
}

/** 由一次真实的打开动作得到一个运行触发的 files 面板。 */
function opened(path = 'package.json'): ProjectionState {
  const result = projectSurface(registered(), input({
    status: 'running',
    messages: [readFile(path)],
    now: 2000,
  }))
  assert.equal(result.action.kind, 'open')
  return result.state
}

test('文件工具触发：打开 files 表面并带上路径', () => {
  const result = projectSurface(registered(), input({
    status: 'running',
    messages: [readFile('package.json')],
    now: 2000,
  }))

  assert.deepEqual(result.action, { kind: 'open', surface: filesSurface('package.json') })
  assert.equal(result.state.origin, 'run')
  assert.equal(result.state.path, 'package.json')
  assert.equal(result.state.runId, 'r1')
})

test('run 结束自动收：2 秒后关闭，之前不动', () => {
  const state = opened('package.json')
  const ended = projectSurface(state, input({
    status: 'idle',
    messages: [readFile('package.json')],
    surface: filesSurface('package.json'),
    now: 5000,
  }))

  assert.equal(ended.action.kind, 'none')
  assert.equal(ended.state.closeAt, 5000 + RUN_CLOSE_DELAY_MS)

  const closed = projectSurface(ended.state, input({
    status: 'idle',
    messages: [readFile('package.json')],
    surface: filesSurface('package.json'),
    now: 5000 + RUN_CLOSE_DELAY_MS,
  }))

  assert.deepEqual(closed.action, { kind: 'close' })
  assert.equal(closed.state.closeAt, undefined)
  assert.equal(closed.state.origin, undefined)
})

test('钉住不收：运行结束后没有收起计划，之后再投影也不关', () => {
  const pinned = setPinned(opened('package.json'), true, 3000)
  const ended = projectSurface(pinned, input({
    status: 'idle',
    messages: [readFile('package.json')],
    surface: filesSurface('package.json'),
    now: 5000,
  }))

  assert.equal(ended.action.kind, 'none')
  assert.equal(ended.state.closeAt, undefined)
  assert.equal(ended.state.pinned, true)

  const later = projectSurface(ended.state, input({
    status: 'idle',
    messages: [readFile('package.json')],
    surface: filesSurface('package.json'),
    now: 60_000,
  }))
  assert.equal(later.action.kind, 'none')
})

test('手动打开不收：用户打开的面板不接管、不自动关闭', () => {
  const manual = projectSurface(INITIAL_PROJECTION, input({
    status: 'running',
    messages: [readFile('package.json')],
    surface: filesSurface('package.json'),
    now: 1000,
  }))
  assert.equal(manual.state.origin, 'manual')

  const ended = projectSurface(manual.state, input({
    status: 'idle',
    messages: [readFile('package.json')],
    surface: filesSurface('package.json'),
    now: 5000,
  }))
  assert.equal(ended.action.kind, 'none')
  assert.equal(ended.state.closeAt, undefined)

  const later = projectSurface(ended.state, input({
    status: 'idle',
    messages: [readFile('package.json')],
    surface: filesSurface('package.json'),
    now: 60_000,
  }))
  assert.equal(later.action.kind, 'none')
  assert.equal(later.state.origin, 'manual')
})

test('钉住复用：同类触发不重开，也不改当前路径', () => {
  const state = setPinned(opened('package.json'), true, 3000)
  const result = projectSurface(state, input({
    status: 'running',
    messages: [readFile('package.json'), readFile('README.md')],
    surface: filesSurface('package.json'),
    now: 4000,
  }))

  assert.deepEqual(result.action, { kind: 'reuse' })
  assert.equal(result.state.path, 'package.json')
})
