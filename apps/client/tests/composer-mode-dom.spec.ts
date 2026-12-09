/**
 * 聊天入口的模式契约（jsdom + 真实 React 根）：
 *
 * 首屏（hero）能选新会话的模式；已有会话只展示模式、不提供切换按钮；
 * 模式列表的加载/失败/空态分开，失败可重试；模式只在建会话时选择。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

/** 需要在 jsdom 上挂到 globalThis 的 DOM 名字。 */
const DOM_GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLSelectElement',
  'HTMLTextAreaElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'DocumentFragment',
  'Text',
  'Comment',
  'MutationObserver',
  'getComputedStyle',
] as const

/** 一个只供 Composer 读取的会话形状。 */
const SESSION = {
  id: 'session-1',
  projectId: 'workspace-1',
  title: '带模式的会话',
  updatedAt: Date.now(),
  pinned: false,
  archived: false,
  status: 'idle',
  messages: [],
  changes: [],
  model: 'deepseek-chat',
  effort: 'high',
  approvalPolicy: 'ask',
  planning: false,
  mode: 'react',
  tokens: { input: 0, output: 0 },
  contextUsed: 0,
  contextWindow: 128_000,
  lastEvent: '尚无运行',
  runChain: [],
}

/** Composer 测试夹具。 */
interface ComposerFixture {
  /** 当前容器。 */
  readonly container: HTMLElement
  /** 按选择器找元素。 */
  readonly find: (selector: string) => Element | null
  /** 按 aria-label 找元素。 */
  readonly labelled: (label: string) => Element | null
  /** 点一个元素并等待状态更新。 */
  readonly click: (element: Element | null) => Promise<void>
  /** 等待所有排队的请求/状态更新。 */
  readonly flush: () => Promise<void>
  /** 卸载并还原全局。 */
  readonly unmount: () => Promise<void>
}

/**
 * 把 jsdom 的 window 装成全局环境，并返回还原函数。
 * @param dom - JSDOM 实例。
 * @returns 还原函数。
 */
function installGlobals(dom: JSDOM): () => void {
  const previous = new Map<string, PropertyDescriptor | undefined>()
  const view = dom.window as unknown as Record<string, unknown>
  for (const key of DOM_GLOBALS) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, {
      value: key === 'window' ? dom.window : view[key],
      configurable: true,
      writable: true,
    })
  }
  for (const key of ['requestAnimationFrame', 'cancelAnimationFrame'] as const) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  }
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: (callback: (time: number) => void) => dom.window.setTimeout(() => callback(Date.now()), 0),
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    value: (handle: number) => dom.window.clearTimeout(handle),
    configurable: true,
    writable: true,
  })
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
 * 在 jsdom 上挂 Composer，并按传入的 store 快照初始化。
 * @param state - 覆盖到 store 的状态。
 * @param fetchStub - 可选的 fetch 桩。
 * @returns 夹具。
 */
async function mountComposer(
  state: Record<string, unknown>,
  fetchStub?: (url: string) => Response | undefined,
): Promise<ComposerFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61094/' })
  const restoreGlobals = installGlobals(dom)
  Object.defineProperty(globalThis, 'fetch', {
    value: (async (input: RequestInfo | URL) => {
      const url = String(input)
      const custom = fetchStub?.(url)
      if (custom) return custom
      return new Response(JSON.stringify({ error: `unexpected ${url}` }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch,
    configurable: true,
    writable: true,
  })

  const react = await import('react')
  const previousReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const { createRoot } = await import('react-dom/client')
  const { useUIStore } = await import('@new-harness/client-ui-core/store')
  const { Composer } = await import('../../../packages/client-ui/chat/src/Composer.tsx')
  const { act, createElement } = react

  await act(async () => {
    useUIStore.setState({
      files: [],
      models: [],
      projects: [],
      sessions: [],
      activeSessionId: '',
      composerDraft: '',
      composerAttachments: [],
      composerMentions: [],
      draftMode: '',
      ...state,
    })
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => { root.render(createElement(Composer)) })
  const flush = async (): Promise<void> => {
    for (let index = 0; index < 8; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    }
  }
  await flush()
  return {
    container,
    find: (selector) => container.querySelector(selector),
    labelled: (label) => container.querySelector(`[aria-label="${label}"]`),
    async click(element) {
      assert.ok(element, '要点击的元素不存在')
      await act(async () => { (element as HTMLElement).click() })
      await flush()
    },
    flush,
    async unmount() {
      await act(async () => { root.unmount() })
      if (previousReact === undefined) delete (globalThis as Record<string, unknown>).React
      else Object.defineProperty(globalThis, 'React', previousReact)
      dom.window.close()
      restoreGlobals()
    },
  }
}

test('1) 首屏可选新会话模式：菜单列出服务端模式，选中后写入 draftMode', async () => {
  const view = await mountComposer({
    modes: [
      { id: 'react', description: '工具循环', builtin: true, routable: true },
      { id: 'review', description: '只读评审', builtin: false, routable: false },
    ],
    modesLoaded: true,
  })
  try {
    assert.equal(view.labelled('选择新会话的模式')?.textContent, '默认模式（建会话后确定）')
    await view.click(view.labelled('选择新会话的模式'))
    const items = Array.from(view.container.querySelectorAll('[role="menuitem"]'))
    assert.deepEqual(items.map((item) => item.textContent?.replace('内置', '').replace('✓', '').trim()), [
      '默认模式建会话后确定',
      'react',
      'review',
    ])
    const review = items.find((item) => item.textContent?.includes('review'))
    await view.click(review ?? null)
    const { useUIStore } = await import('@new-harness/client-ui-core/store')
    assert.equal(useUIStore.getState().draftMode, 'review')
    assert.equal(view.container.querySelectorAll('[role="menuitem"]').length, 0, '选中后菜单关闭')
    assert.match(view.labelled('选择新会话的模式')?.textContent ?? '', /review/)
  } finally {
    await view.unmount()
  }
})

test('2) 模式列表加载/失败/空态分开，失败可重试', async () => {
  const view = await mountComposer({ modes: [], modesLoaded: false })
  try {
    await view.click(view.labelled('选择新会话的模式'))
    assert.match(view.container.textContent ?? '', /正在读取模式列表/)
  } finally {
    await view.unmount()
  }

  const failed = await mountComposer({
    modes: [],
    modesLoaded: true,
    modesError: '无法连接本地 Harness 服务。',
  }, (url) => {
    if (url === '/api/modes') {
      return new Response(JSON.stringify({
        modes: [{ id: 'react', description: '工具循环', builtin: true, routable: true }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return undefined
  })
  try {
    await failed.click(failed.labelled('选择新会话的模式'))
    assert.match(failed.container.textContent ?? '', /模式列表读取失败：无法连接本地 Harness 服务/)
    const retry = Array.from(failed.container.querySelectorAll('button')).find((button) => button.textContent?.includes('重新读取模式'))
    await failed.click(retry ?? null)
    const { useUIStore } = await import('@new-harness/client-ui-core/store')
    const modes = useUIStore.getState().modes
    assert.deepEqual(modes.map((mode) => mode.id), ['react'])
    assert.equal(useUIStore.getState().modesError, undefined)
  } finally {
    await failed.unmount()
  }
})

test('3) 已有会话只展示模式：没有切换入口，文案写明创建时确定', async () => {
  const view = await mountComposer({ sessions: [SESSION], activeSessionId: 'session-1' })
  try {
    const pill = view.labelled('会话模式 react，在创建会话时确定，会话内不可切换')
    assert.ok(pill, '应展示只读模式 pill')
    assert.match(pill?.textContent ?? '', /react/)
    assert.equal(view.labelled('选择新会话的模式'), null, '已有会话不给切换入口')
    assert.doesNotMatch(view.container.textContent ?? '', /切换模式/)
    assert.match(pill?.getAttribute('title') ?? '', /不可切换/)
  } finally {
    await view.unmount()
  }
})
