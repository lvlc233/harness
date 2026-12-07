/**
 * UI 行装配的 DOM 契约：useUiRows 读取 ui.rows 覆盖、UiSlot 按 slot 渲染、
 * 每行独立 ErrorBoundary。用 jsdom 挂真实 React 根，不渲染整页。
 *
 * 这些测试只覆盖行装配与错误隔离；视觉与页面交互由人工验收。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { ComponentType, ReactElement } from 'react'
import type { ResolvedRows, UiRow } from '../src/ui/rows.ts'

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
  'HTMLImageElement',
  'MutationObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const

/**
 * 把 jsdom 的 window 装成全局环境，并返回还原函数。
 * @param dom - 本次测试使用的 JSDOM 实例。
 * @returns 还原全局环境的函数。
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
  previous.set(
    'IS_REACT_ACT_ENVIRONMENT',
    Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT'),
  )
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
    writable: true,
  })
  return () => {
    for (const [key, descriptor] of previous) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[key]
      else Object.defineProperty(globalThis, key, descriptor)
    }
  }
}

/** 一个已挂载的 React 根。 */
interface Mounted {
  /** React 容器。 */
  readonly container: HTMLElement
  /** React act。 */
  readonly act: (callback: () => Promise<void> | void) => Promise<void>
  /** 卸载并还原全局。 */
  unmount(): Promise<void>
}

/**
 * 在 jsdom 上挂一个 React 元素。
 * @param element - 要渲染的元素。
 * @returns 容器、act 与卸载函数。
 */
async function mount(element: ReactElement): Promise<Mounted> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://127.0.0.1:61094/',
  })
  const restoreGlobals = installGlobals(dom)
  const [react, { createRoot }] = await Promise.all([
    import('react'),
    import('react-dom/client'),
  ])
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', {
    value: react,
    configurable: true,
    writable: true,
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await react.act(async () => {
    root.render(element)
  })
  return {
    container,
    act: react.act,
    async unmount() {
      await react.act(async () => {
        root.unmount()
      })
      if (restoreReact === undefined) delete (globalThis as Record<string, unknown>).React
      else Object.defineProperty(globalThis, 'React', restoreReact)
      dom.window.close()
      restoreGlobals()
    },
  }
}

/** 纯文本行。 */
function textRow(text: string): ComponentType<Record<string, unknown>> {
  return () => text
}

test('1) resolveRows + UiSlot：disabled 删除、use 换组件、order 排序', async () => {
  const [{ resolveRows }, { UiSlot }] = await Promise.all([
    import('../src/ui/rows.ts'),
    import('../src/ui/UiSlot.tsx'),
  ])
  const defaults: UiRow[] = [
    { id: 'a', slot: 'stage', component: textRow('A') },
    { id: 'b', slot: 'stage', component: textRow('B') },
    { id: 'c', slot: 'stage', component: textRow('C') },
  ]
  const rows: ResolvedRows = resolveRows(defaults, [
    { id: 'b', disabled: true },
    { id: 'a', use: 'c', order: -1 },
  ])
  const react = await import('react')
  const view = await mount(react.createElement(UiSlot, { name: 'stage', rows }))
  try {
    assert.equal(view.container.textContent, 'CC')
    assert.equal(view.container.textContent?.includes('B'), false)
  } finally {
    await view.unmount()
  }
})

test('2) ErrorBoundary：一行抛错不影响其它行', async () => {
  const originalError = console.error
  console.error = () => {}
  try {
    const [{ resolveRows }, { UiSlot }] = await Promise.all([
      import('../src/ui/rows.ts'),
      import('../src/ui/UiSlot.tsx'),
    ])
    const Boom = (): never => {
      throw new Error('row boom')
    }
    const rows = resolveRows([
      { id: 'good', slot: 'stage', component: textRow('good-row') },
      { id: 'boom', slot: 'stage', component: Boom },
    ])
    const react = await import('react')
    const view = await mount(react.createElement(UiSlot, { name: 'stage', rows }))
    try {
      const text = view.container.textContent ?? ''
      // 正常行照常渲染；崩掉的行显示可见错误，不静默吞掉。
      assert.match(text, /good-row/)
      assert.match(text, /这一块渲染失败/)
      assert.match(text, /row boom/)
      assert.equal(view.container.querySelectorAll('[role="alert"]').length, 1)
    } finally {
      await view.unmount()
    }
  } finally {
    console.error = originalError
  }
})

test('3) useUiRows：ui.rows.json 的 disabled/order 在真实 hook 里生效', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://127.0.0.1:61094/',
  })
  const restoreGlobals = installGlobals(dom)
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/ui-plugins/boot.json')) {
      return new Response(JSON.stringify({
        release: { version: '1.0.0', commit: null },
        revision: 'boot-1',
        entries: [],
        warnings: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/ui.rows.json')) {
      return new Response(JSON.stringify({
        rows: [
          { id: 'files', disabled: true },
          { id: 'tasks', order: -1 },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch
  try {
    const [react, { useUiRows }] = await Promise.all([
      import('react'),
      import('../src/ui/useUiRows.ts'),
    ])
    function Probe(): ReactElement {
      const rows = useUiRows()
      return react.createElement('div', { 'data-stage': rows.stage.map((row) => row.id).join(',') })
    }
    const view = await mount(react.createElement(Probe))
    try {
      let value = ''
      for (let index = 0; index < 50; index += 1) {
        await view.act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5))
        })
        value = view.container.querySelector('[data-stage]')?.getAttribute('data-stage') ?? ''
        if (value.includes('tasks') && value.includes('chat') && !value.includes('files')) break
      }
      assert.equal(value, 'tasks,chat,insights,extensions')
    } finally {
      await view.unmount()
    }
  } finally {
    globalThis.fetch = originalFetch
    dom.window.close()
    restoreGlobals()
  }
})
