/**
 * 运行投影纯函数的契约测试：只喂 run 快照与 dock 里的面板，断言按面板结算的动作。
 *
 * 场景：规则表两条规则各产出一个 claim、同 id 同 key 复用、换 key 更新参数并
 * 提到最后、每个面板的 closeAt 独立、钉住与手动打开的面板不被运行收起、换会话
 * 只收由运行打开的面板。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatItem, ChatToolItem, ToolRun } from '@new-harness/client-ui-core/types'
import {
  FILES_SURFACE_ID,
  INITIAL_PROJECTION,
  RUN_CLOSE_DELAY_MS,
  SUBAGENTS_SURFACE_ID,
  SURFACE_RULES,
  projectPanels,
  setPinned,
  type OpenSurface,
  type ProjectionInput,
  type ProjectionState,
} from '../src/runtime/projection.ts'

/** 一张工具卡；调用方只写用例关心的工具字段。 */
function toolItem(tool: Pick<ToolRun, 'id' | 'kind' | 'label' | 'input'>): ChatToolItem {
  return { kind: 'tool', id: tool.id, ts: 1, tool: { ...tool, status: 'done', startedAt: 1 } }
}

/** 一条文件类工具卡：工具名用仓库真实的 `read_file`，参数带工作区路径。 */
function readFile(path: string): ChatToolItem {
  return toolItem({ id: `tool-${path}`, kind: 'mcp', label: 'read_file', input: JSON.stringify({ path }) })
}

/** 一条子代理工具卡；默认用 `delegate` 这个真实工具名。 */
function subagent(label = 'delegate', kind: ToolRun['kind'] = 'subagent'): ChatToolItem {
  return toolItem({ id: `tool-${label}`, kind, label, input: JSON.stringify({ prompt: '看下任务' }) })
}

/** dock 里的文件面板。 */
const FILES_OPEN: OpenSurface = { id: FILES_SURFACE_ID, params: { path: 'package.json' } }

/** dock 里的子代理面板。 */
const SUBAGENTS_OPEN: OpenSurface = { id: SUBAGENTS_SURFACE_ID, params: {} }

/** 一次投影输入；只写用例关心的字段。 */
function input(overrides: Partial<ProjectionInput> & Pick<ProjectionInput, 'status' | 'now'>): ProjectionInput {
  return {
    sessionId: 's1',
    runId: 'r1',
    messages: [],
    panels: [],
    ...overrides,
  }
}

/** 先让投影登记会话与运行（真实界面里工具调用总在会话出现之后到达）。 */
function registered(now = 1000): ProjectionState {
  return projectPanels(INITIAL_PROJECTION, input({ status: 'running', now })).state
}

/** 同一轮里出现一次文件调用与一次子代理调用，两个面板同时打开。 */
function openBoth(now = 2000): { state: ProjectionState; messages: ChatItem[] } {
  const messages: ChatItem[] = [readFile('package.json'), subagent()]
  const result = projectPanels(registered(), input({ status: 'running', messages, now }))
  assert.deepEqual(result.actions.map((action) => action.kind), ['open', 'open'])
  return { state: result.state, messages }
}

test('规则表：文件与子代理各产出一个 claim，两个面板同时打开', () => {
  assert.ok(SURFACE_RULES.length >= 2, '规则表至少有两条规则')

  const { state, actions } = projectPanels(registered(), input({
    status: 'running',
    messages: [readFile('package.json'), subagent()],
    now: 2000,
  }))

  assert.deepEqual(actions, [
    { kind: 'open', id: FILES_SURFACE_ID, params: { path: 'package.json' } },
    { kind: 'open', id: SUBAGENTS_SURFACE_ID, params: {} },
  ])
  assert.deepEqual(Object.keys(state.panels), [FILES_SURFACE_ID, SUBAGENTS_SURFACE_ID])
  assert.equal(state.panels[FILES_SURFACE_ID].origin, 'run')
  assert.equal(state.panels[FILES_SURFACE_ID].key, 'package.json')
  assert.equal(state.panels[SUBAGENTS_SURFACE_ID].origin, 'run')
  assert.equal(state.panels[SUBAGENTS_SURFACE_ID].key, SUBAGENTS_SURFACE_ID)
})

test('子代理规则也认 label：不是 subagent 种类但名字是 delegate 也算', () => {
  const result = projectPanels(registered(), input({
    status: 'running',
    messages: [subagent('delegate', 'mcp')],
    now: 2000,
  }))

  assert.deepEqual(result.actions, [{ kind: 'open', id: SUBAGENTS_SURFACE_ID, params: {} }])
})

test('同 id 同 key 复用：同一个文件再次出现不重开、不更新', () => {
  const { state, messages } = openBoth()
  const result = projectPanels(state, input({
    status: 'running',
    messages: [...messages, readFile('package.json')],
    panels: [FILES_OPEN, SUBAGENTS_OPEN],
    now: 3000,
  }))

  assert.deepEqual(result.actions, [])
  assert.equal(result.state.panels[FILES_SURFACE_ID].key, 'package.json')
})

test('换 path 更新：同一面板换内容时更新参数并提到最后', () => {
  const { state, messages } = openBoth()
  const result = projectPanels(state, input({
    status: 'running',
    messages: [...messages, readFile('README.md')],
    panels: [FILES_OPEN, SUBAGENTS_OPEN],
    now: 3000,
  }))

  assert.deepEqual(result.actions, [
    { kind: 'update', id: FILES_SURFACE_ID, params: { path: 'README.md' } },
  ])
  assert.equal(result.state.panels[FILES_SURFACE_ID].key, 'README.md')
  // 更新过的面板排到 dock 最后。
  assert.deepEqual(Object.keys(result.state.panels), [SUBAGENTS_SURFACE_ID, FILES_SURFACE_ID])
})

test('各自 closeAt 独立：运行结束后每个由运行打开的面板各自 2 秒收', () => {
  const { state, messages } = openBoth()
  const ended = projectPanels(state, input({
    status: 'idle',
    messages,
    panels: [FILES_OPEN, SUBAGENTS_OPEN],
    now: 5000,
  }))

  assert.deepEqual(ended.actions, [])
  assert.equal(ended.state.panels[FILES_SURFACE_ID].closeAt, 5000 + RUN_CLOSE_DELAY_MS)
  assert.equal(ended.state.panels[SUBAGENTS_SURFACE_ID].closeAt, 5000 + RUN_CLOSE_DELAY_MS)

  const closed = projectPanels(ended.state, input({
    status: 'idle',
    messages,
    panels: [FILES_OPEN, SUBAGENTS_OPEN],
    now: 5000 + RUN_CLOSE_DELAY_MS,
  }))

  assert.deepEqual(closed.actions, [
    { kind: 'close', id: FILES_SURFACE_ID },
    { kind: 'close', id: SUBAGENTS_SURFACE_ID },
  ])
  assert.deepEqual(closed.state.panels, {})
})

test('钉住不收：只影响自己，另一个面板照常收起', () => {
  const { state, messages } = openBoth()
  const pinned = setPinned(state, FILES_SURFACE_ID, true, 3000)
  const ended = projectPanels(pinned, input({
    status: 'idle',
    messages,
    panels: [FILES_OPEN, SUBAGENTS_OPEN],
    now: 5000,
  }))

  assert.equal(ended.state.panels[FILES_SURFACE_ID].closeAt, undefined)
  assert.equal(ended.state.panels[SUBAGENTS_SURFACE_ID].closeAt, 5000 + RUN_CLOSE_DELAY_MS)

  const closed = projectPanels(ended.state, input({
    status: 'idle',
    messages,
    panels: [FILES_OPEN, SUBAGENTS_OPEN],
    now: 5000 + RUN_CLOSE_DELAY_MS,
  }))

  assert.deepEqual(closed.actions, [{ kind: 'close', id: SUBAGENTS_SURFACE_ID }])
  assert.notEqual(closed.state.panels[FILES_SURFACE_ID], undefined)
  assert.equal(closed.state.panels[FILES_SURFACE_ID].pinned, true)
})

test('手动打开不收：运行不接管、不更新，结束后也不排收起', () => {
  const manual = projectPanels(registered(), input({
    status: 'running',
    messages: [],
    panels: [FILES_OPEN],
    now: 2000,
  }))
  assert.deepEqual(manual.actions, [])
  assert.equal(manual.state.panels[FILES_SURFACE_ID].origin, 'manual')

  const ignored = projectPanels(manual.state, input({
    status: 'running',
    messages: [readFile('README.md')],
    panels: [FILES_OPEN],
    now: 3000,
  }))
  assert.deepEqual(ignored.actions, [])
  assert.equal(ignored.state.panels[FILES_SURFACE_ID].key, '')

  const ended = projectPanels(ignored.state, input({
    status: 'idle',
    messages: [readFile('README.md')],
    panels: [FILES_OPEN],
    now: 5000,
  }))
  assert.equal(ended.state.panels[FILES_SURFACE_ID].closeAt, undefined)

  const later = projectPanels(ended.state, input({
    status: 'idle',
    messages: [readFile('README.md')],
    panels: [FILES_OPEN],
    now: 60_000,
  }))
  assert.deepEqual(later.actions, [])
  assert.equal(later.state.panels[FILES_SURFACE_ID].origin, 'manual')
})

test('换会话：只收由运行打开的面板，手动面板保留', () => {
  const { state, messages } = openBoth()
  const withManual = projectPanels(state, input({
    status: 'running',
    messages,
    panels: [FILES_OPEN, SUBAGENTS_OPEN, { id: 'usage', params: {} }],
    now: 2500,
  }))
  assert.equal(withManual.state.panels.usage.origin, 'manual')

  const switched = projectPanels(withManual.state, input({
    sessionId: 's2',
    status: 'idle',
    messages: [],
    panels: [FILES_OPEN, SUBAGENTS_OPEN, { id: 'usage', params: {} }],
    now: 6000,
  }))
  assert.deepEqual(switched.actions, [
    { kind: 'close', id: FILES_SURFACE_ID },
    { kind: 'close', id: SUBAGENTS_SURFACE_ID },
  ])
  assert.deepEqual(Object.keys(switched.state.panels), ['usage'])

  const later = projectPanels(switched.state, input({
    sessionId: 's2',
    status: 'idle',
    messages: [],
    panels: [{ id: 'usage', params: {} }],
    now: 7000,
  }))
  assert.deepEqual(later.actions, [])
  assert.equal(later.state.panels.usage.origin, 'manual')
})
