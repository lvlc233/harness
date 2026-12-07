/**
 * Inspector 文件/上下文两个页签的契约（jsdom + 真实 React 根）：
 *
 * 1. 没有真实数据时只显示空态：不出现旧版硬编码的「最近读取」路径，也不出现
 *    伪造的项目记忆条目或可切换的假开关。
 * 2. 有真实 `files`（`/api/tree` 快照）与真实 `openFiles` 时，显示的是这些
 *    真实路径，而不是任何固定列表。
 *
 * 像素与样式由页面验收覆盖，这里只断言数据来源。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { Session } from '@new-harness/client-ui-core/types'
import type { WorkbenchProjection } from '@new-harness/client-ui-core/workbench'

/** Inspector 的页签集合来自工作台投影；这里按工具循环模式给全部页签。 */
const WORKBENCH: WorkbenchProjection = {
  mode: 'react',
  views: ['chat', 'files', 'tasks', 'insights', 'extensions'],
  inspectorTabs: ['activity', 'trace', 'files', 'changes', 'context', 'subagents'],
  composer: { attach: true, mention: true, plan: true, approvals: true },
  shortcuts: ['palette', 'newSession', 'sidebar', 'search', 'settings', 'latest', 'stopRun', 'inspectorTabs'],
  phases: [],
  tools: true,
}

/** 需要在 jsdom 上挂到 globalThis 的 DOM 名字。 */
const DOM_GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'localStorage',
  'HTMLElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'DocumentFragment',
  'Text',
  'Comment',
  'MutationObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const

/**
 * 把 jsdom 的 window 装成全局环境，并返回还原函数。
 * @param dom - JSDOM 实例。
 * @returns 还原函数。
 */
function installGlobals(dom: JSDOM): () => void {
  const previous = new Map<string, PropertyDescriptor | undefined>()
  const view = dom.window as unknown as Record<string, unknown>
  for (const key of DOM_GLOBALS) {
    const value = key === 'window' ? dom.window : view[key]
    if (value === undefined) continue
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  previous.set('IS_REACT_ACT_ENVIRONMENT', Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT'))
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true })
  return () => {
    for (const [key, descriptor] of previous) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[key]
      else Object.defineProperty(globalThis, key, descriptor)
    }
  }
}

/**
 * 造一个 Inspector 用得上的最小会话。
 * @returns 会话夹具。
 */
function sessionFixture(): Session {
  return {
    id: 'session-test',
    projectId: 'local',
    title: '测试会话',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    archived: false,
    status: 'idle',
    messages: [],
    changes: [],
    model: 'deepseek-chat',
    effort: 'high',
    approvalPolicy: 'ask',
    tokens: { input: 0, output: 0 },
    contextUsed: 0,
    contextWindow: 200_000,
    lastEvent: '尚无运行',
    runChain: [],
  }
}

/** 渲染夹具。 */
interface InspectorFixture {
  /** 设置 store 后重新渲染。 */
  readonly render: (state: Record<string, unknown>) => Promise<void>
  /** 清理。 */
  readonly unmount: () => Promise<void>
}

/**
 * 在 jsdom 上挂一个 Inspector。
 * @returns 夹具。
 */
async function mountInspector(): Promise<InspectorFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61093/' })
  const restoreGlobals = installGlobals(dom)
  const react = await import('react')
  const { createRoot } = await import('react-dom/client')
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const { Inspector } = await import('../src/Inspector.tsx')
  const { useUIStore } = await import('@new-harness/client-ui-core/store')
  const session = sessionFixture()
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const { act, createElement } = react
  return {
    render: async (state) => {
      await act(async () => {
        useUIStore.setState({
          sessions: [session],
          activeSessionId: session.id,
          ...state,
        })
        root.render(createElement(Inspector, { workbench: WORKBENCH }))
      })
    },
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
      if (restoreReact === undefined) delete (globalThis as Record<string, unknown>).React
      else Object.defineProperty(globalThis, 'React', restoreReact)
      dom.window.close()
      restoreGlobals()
    },
  }
}

test('文件页签没有真实数据时只显示空态，不出现硬编码最近文件', async () => {
  const fixture = await mountInspector()
  try {
    await fixture.render({
      inspectorTab: 'files',
      files: [],
      filesLoaded: true,
      filesError: undefined,
      openFiles: [],
      fileProjectId: null,
      activeProjectId: 'local',
    })
    const text = document.body.textContent ?? ''
    assert.match(text, /还没有打开过文件。/)
    assert.match(text, /工作区没有可显示的文件。/)
    // 旧版硬编码列表一个都不能出现。
    for (const fake of [
      'docs/architecture.md',
      'tests/stream.test.ts',
      'src/components/Composer.tsx',
      'RunInspector.tsx',
    ]) {
      assert.equal(text.includes(fake), false, `不应出现硬编码路径 ${fake}`)
    }
  } finally {
    await fixture.unmount()
  }
})

test('文件页签显示真实 openFiles 与 /api/tree 快照里的路径', async () => {
  const fixture = await mountInspector()
  try {
    await fixture.render({
      inspectorTab: 'files',
      filesLoaded: true,
      filesError: undefined,
      files: [
        {
          id: '',
          name: '工作区',
          path: '',
          type: 'dir',
          children: [
            { id: 'AGENTS.md', name: 'AGENTS.md', path: 'AGENTS.md', type: 'file' },
            { id: 'packages', name: 'packages', path: 'packages', type: 'dir', children: [] },
          ],
        },
      ],
      openFiles: ['packages/client-ui/core/src/store.ts'],
      fileProjectId: 'local',
      activeProjectId: 'local',
    })
    const text = document.body.textContent ?? ''
    assert.match(text, /packages\/client-ui\/core\/src\/store\.ts/)
    assert.match(text, /AGENTS\.md/)
    assert.equal(text.includes('还没有打开过文件。'), false)
    assert.equal(text.includes('工作区没有可显示的文件。'), false)
  } finally {
    await fixture.unmount()
  }
})

test('上下文页签没有真实记忆后端时显示空态，不伪造条目与开关', async () => {
  const fixture = await mountInspector()
  try {
    await fixture.render({
      inspectorTab: 'context',
      files: [],
      filesLoaded: true,
    })
    const text = document.body.textContent ?? ''
    // 记忆条目接口不存在时只说“没有提供”，不写“0 条注入”这种像数据的数量。
    assert.match(text, /宿主没有提供记忆条目接口/)
    assert.match(text, /未接入/)
    assert.equal(text.includes('0 条注入'), false)
    assert.equal(text.includes('提交前必须运行 npm run check'), false)
    assert.equal(text.includes('会话记忆'), false)
    assert.equal(text.includes('用户偏好'), false)
    // 旧版假开关（可切换的 memory-row）不再渲染。
    assert.equal(document.querySelectorAll('.memory-row').length, 0)
  } finally {
    await fixture.unmount()
  }
})
