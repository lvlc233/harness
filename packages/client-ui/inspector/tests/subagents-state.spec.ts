/**
 * Inspector 子代理页签的真实状态契约（jsdom + 真实 React 根 + 假 fetch）：
 *
 * 1. 首次读取时显示 loading，而不是先渲染“没有活跃子代理”；
 * 2. 空列表才是空态；
 * 3. 读取失败显示错误与重试入口，不静默吞掉。
 *
 * Agent 树本身是 `/api/subagents` 的内核视图，不在这里加插件协议。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { WorkbenchProjection } from '@new-harness/client-ui-core/workbench'

/** Inspector 的页签集合来自工作台投影；子代理页签只在工具面成立。 */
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

/** 一次渲染的观察面。 */
interface Fixture {
  /** 放行被 defer 的请求。 */
  readonly release: () => void
  /** 刷新异步状态。 */
  readonly flush: (rounds?: number) => Promise<void>
  /** 清理。 */
  readonly unmount: () => Promise<void>
}

/**
 * 在 jsdom 上挂 Inspector 的子代理页签。
 * @param reply - `/api/subagents` 的回包；为 undefined 时请求挂起。
 * @returns 夹具。
 */
async function mountInspector(reply: (() => { status: number; body: unknown }) | undefined): Promise<Fixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61093/' })
  const restoreGlobals = installGlobals(dom)
  const previousFetch = globalThis.fetch
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
    assert.equal(path, '/api/subagents')
    if (reply === undefined) await gate
    const value = reply === undefined ? { status: 200, body: { subagents: [] } } : reply()
    return new Response(JSON.stringify(value.body), {
      status: value.status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  const react = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useUIStore } = await import('@new-harness/client-ui-core/store')
  useUIStore.setState({
    inspectorTab: 'subagents',
    activeSessionId: 'session-test',
    sessions: [{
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
    }],
  })
  const { Inspector } = await import('../src/Inspector.tsx')
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const { act, createElement } = react
  await act(async () => {
    root.render(createElement(Inspector, { workbench: WORKBENCH }))
  })
  return {
    release: () => release?.(),
    flush: async (rounds = 3) => {
      for (let index = 0; index < rounds; index += 1) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
      }
    },
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
      globalThis.fetch = previousFetch
      if (restoreReact === undefined) delete (globalThis as Record<string, unknown>).React
      else Object.defineProperty(globalThis, 'React', restoreReact)
      dom.window.close()
      restoreGlobals()
    },
  }
}

test('1) 读取中显示 loading，空列表才是空态', async () => {
  const fixture = await mountInspector(undefined)
  try {
    assert.match(document.body.textContent ?? '', /正在读取子代理…/)
    assert.equal((document.body.textContent ?? '').includes('当前没有活跃子代理'), false)
    fixture.release()
    await fixture.flush()
    assert.match(document.body.textContent ?? '', /当前没有活跃子代理/)
    assert.equal((document.body.textContent ?? '').includes('正在读取子代理…'), false)
  } finally {
    await fixture.unmount()
  }
})

test('2) 读取失败显示错误原因为可重试', async () => {
  const fixture = await mountInspector(() => ({ status: 500, body: { error: 'subagent registry unavailable' } }))
  try {
    await fixture.flush()
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    assert.match(alerts.join('\n'), /子代理读取失败：subagent registry unavailable/)
    assert.ok(document.querySelector('[aria-label="重新读取子代理"]') !== null)
  } finally {
    await fixture.unmount()
  }
})
