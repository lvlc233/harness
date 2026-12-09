/**
 * 设置 → 模式面板的组件契约（jsdom + 真实 React 根 + fetch 桩）：
 *
 * 列表读取与内置只读；新建/另存副本；服务端校验失败时展示服务端消息且不写盘；
 * 保存成功后重读；保存成功但重读失败时不能说成“保存失败”；删除后回落到剩余列表。
 * 不发真实请求，像素外观由页面验收覆盖。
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

/** 一份内置 react 模式的返回体。 */
const REACT_CONTENT = '---\nid: react\ndescription: tool loop\ncapabilities:\n  model:\n    required: true\n  tools:\n    required: false\norganization: tool-loop\n---\n\nWork.\n'
const REACT_CONTRACT = {
  id: 'react',
  description: 'tool loop',
  prompt: 'Work.',
  capabilities: { model: { required: true }, tools: { required: false } },
  organization: { kind: 'tool-loop' },
}

/** 一次被拦截的请求。 */
interface Captured {
  readonly url: string
  readonly method: string
  readonly body?: unknown
}

/** 面板测试夹具。 */
interface PanelFixture {
  /** 捕获到的全部请求。 */
  readonly calls: Captured[]
  /** 当前容器。 */
  readonly container: HTMLElement
  /** 设置下一次响应的覆盖；传 undefined 清除。 */
  readonly respond: (handler: ((request: Captured) => Response | undefined) | undefined) => void
  /** 按选择器找元素。 */
  readonly find: (selector: string) => Element | null
  /** 按文字找按钮。 */
  readonly button: (text: string) => HTMLButtonElement
  /** 点一个元素并等待状态更新。 */
  readonly click: (element: Element) => Promise<void>
  /** 改输入值并等待状态更新。 */
  readonly change: (selector: string, value: string) => Promise<void>
  /** 等待所有排队的请求/状态更新。 */
  readonly flush: () => Promise<void>
  /** 当前 store 里的 toast 文案。 */
  readonly toasts: () => string[]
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
  // jsdom 没有 rAF；面板本身不依赖动画，但 store 与 React 会调用。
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
 * 挂载设置里的模式面板，并用 fetch 桩代替真实 `/api/modes`。
 * @param initialRespond - 首次渲染前就生效的响应覆盖；省略时用默认的内置 react 列表。
 * @returns 夹具。
 */
async function mountPanel(initialRespond?: (request: Captured) => Response | undefined): Promise<PanelFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61094/' })
  const restoreGlobals = installGlobals(dom)
  const calls: Captured[] = []
  let override: ((request: Captured) => Response | undefined) | undefined = initialRespond
  // 默认：一个内置 react 模式的列表与详情。
  const fallback = (request: Captured): Response => {
    if (request.url === '/api/modes' && request.method === 'GET') {
      return new Response(JSON.stringify({
        modes: [{ id: 'react', description: 'tool loop', builtin: true, routable: true }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (request.url === '/api/modes/react' && request.method === 'GET') {
      return new Response(JSON.stringify({ mode: REACT_CONTRACT, builtin: true, content: REACT_CONTENT }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ error: `unexpected ${request.method} ${request.url}` }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  }
  Object.defineProperty(globalThis, 'fetch', {
    value: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      const request = { url, method, ...(body === undefined ? {} : { body }) }
      calls.push(request)
      return override?.(request) ?? fallback(request)
    }) as typeof fetch,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(dom.window, 'confirm', { value: () => true, configurable: true, writable: true })

  const react = await import('react')
  const previousReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const { createRoot } = await import('react-dom/client')
  const { useUIStore } = await import('@new-harness/client-ui-core/store')
  // 面板没有单独的包导出：测试直接挂源文件，避免为测试扩大公开 API。
  const { ModesPanel } = await import('../../../packages/client-ui/settings/src/ModesPanel.tsx')
  const { act, createElement } = react

  useUIStore.setState({ toasts: [] })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => { root.render(createElement(ModesPanel)) })

  const flush = async (): Promise<void> => {
    // 列表 → 详情 → 校验 → 保存 → 重读是多段 promise 链；逐 tick 推进直到没有新请求。
    for (let index = 0; index < 12; index += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    }
  }
  await flush()

  return {
    calls,
    container,
    respond(handler) { override = handler },
    find: (selector) => container.querySelector(selector),
    button(text) {
      const button = Array.from(container.querySelectorAll('button')).find((entry) => entry.textContent?.trim() === text)
      assert.ok(button, `找不到按钮 ${text}`)
      return button as HTMLButtonElement
    },
    async click(element) {
      await act(async () => { (element as HTMLElement).click() })
      await flush()
    },
    async change(selector, value) {
      const element = container.querySelector(selector)
      assert.ok(element, `找不到控件 ${selector}`)
      const prototype = element instanceof dom.window.HTMLTextAreaElement
        ? dom.window.HTMLTextAreaElement.prototype
        : element instanceof dom.window.HTMLSelectElement
          ? dom.window.HTMLSelectElement.prototype
          : dom.window.HTMLInputElement.prototype
      const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value')
      assert.ok(descriptor?.set, '控件没有原生 value setter')
      await act(async () => {
        descriptor.set?.call(element, value)
        element.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
        element.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      })
      await flush()
    },
    flush,
    toasts: () => useUIStore.getState().toasts.map((toast) => toast.text),
    async unmount() {
      await act(async () => { root.unmount() })
      if (previousReact === undefined) delete (globalThis as Record<string, unknown>).React
      else Object.defineProperty(globalThis, 'React', previousReact)
      dom.window.close()
      restoreGlobals()
    },
  }
}

/** 找当前模式面板里的保存按钮。 */
function saveButton(view: PanelFixture): HTMLButtonElement {
  return view.button('保存')
}

test('1) 列表与详情来自真实请求；内置模式只读，编辑器禁用', async () => {
  const view = await mountPanel()
  try {
    assert.deepEqual(view.calls.map((call) => `${call.method} ${call.url}`), [
      'GET /api/modes',
      'GET /api/modes/react',
    ])
    assert.ok(view.find('[aria-label="打开模式 react"]'))
    assert.match(view.container.textContent ?? '', /内置只读/)
    assert.equal(view.find('input[aria-label="模式 id"]')?.hasAttribute('disabled'), true)
    assert.equal(view.find('select[aria-label="组织方式"]')?.hasAttribute('disabled'), true)
    assert.equal(saveButton(view).hasAttribute('disabled'), true, '内置模式不能保存')
    assert.equal(view.button('删除').hasAttribute('disabled'), true, '内置模式不能删除')
    assert.doesNotMatch(view.container.textContent ?? '', /节点|骨架|图编辑器/)
  } finally {
    await view.unmount()
  }
})

test('2) 服务端校验失败：展示服务端消息，不调 POST /api/modes，草稿保留', async () => {
  const view = await mountPanel()
  try {
    await view.click(view.button('新建模式'))
    await view.change('input[aria-label="模式 id"]', 'review')
    await view.change('input[aria-label="模式说明"]', '只读评审')
    view.respond((request) => {
      if (request.url === '/api/modes/validate') {
        return new Response(JSON.stringify({ ok: false, error: 'organization requires the "tools" capability' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      return undefined
    })
    await view.click(saveButton(view))
    const modesPosts = view.calls.filter((call) => call.url === '/api/modes' && call.method === 'POST')
    assert.equal(modesPosts.length, 0, '服务端校验失败不能保存')
    assert.match(view.container.textContent ?? '', /organization requires the "tools" capability/)
    assert.ok(view.toasts().some((text) => text.includes('没有保存')))
    assert.equal((view.find('input[aria-label="模式 id"]') as HTMLInputElement).value, 'review', '草稿不能被清掉')
  } finally {
    await view.unmount()
  }
})

test('3) 校验通过后写入并重读：保存成功、列表更新、不再显示未保存改动', async () => {
  const view = await mountPanel()
  try {
    await view.click(view.button('新建模式'))
    await view.change('input[aria-label="模式 id"]', 'review')
    await view.change('input[aria-label="模式说明"]', '只读评审')
    const savedContract = {
      id: 'review',
      description: '只读评审',
      capabilities: { model: { required: true } },
      organization: { kind: 'single' },
    }
    view.respond((request) => {
      if (request.url === '/api/modes/validate') {
        return new Response(JSON.stringify({ ok: true, mode: savedContract }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (request.url === '/api/modes' && request.method === 'POST') {
        return new Response(JSON.stringify({ mode: savedContract }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (request.url === '/api/modes/review' && request.method === 'GET') {
        return new Response(JSON.stringify({
          mode: savedContract,
          builtin: false,
          content: '---\nid: review\ndescription: 只读评审\ncapabilities:\n  model:\n    required: true\norganization: single\n---\n',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return undefined
    })
    await view.click(saveButton(view))

    const posts = view.calls.filter((call) => call.url === '/api/modes' && call.method === 'POST')
    assert.equal(posts.length, 1)
    assert.equal((posts[0]?.body as { id?: string } | undefined)?.id, 'review')
    assert.match((posts[0]?.body as { content?: string } | undefined)?.content ?? '', /^---\nid: review/)
    assert.match(view.container.textContent ?? '', /review/)
    assert.doesNotMatch(view.container.textContent ?? '', /有未保存改动/)
    assert.ok(view.toasts().some((text) => text === '模式已保存'))
    assert.ok(view.find('[aria-label="打开模式 review"]'), '保存后列表应包含新模式')
  } finally {
    await view.unmount()
  }
})

test('4) 保存成功但重读失败：提示“已保存但重新读取失败”，不说保存失败', async () => {
  const view = await mountPanel()
  try {
    await view.click(view.button('新建模式'))
    await view.change('input[aria-label="模式 id"]', 'review')
    view.respond((request) => {
      if (request.url === '/api/modes/validate') {
        return new Response(JSON.stringify({
          ok: true,
          mode: { id: 'review', capabilities: { model: { required: true } }, organization: { kind: 'single' } },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (request.url === '/api/modes' && request.method === 'POST') {
        return new Response(JSON.stringify({ mode: { id: 'review' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (request.url === '/api/modes/review' && request.method === 'GET') {
        return new Response(JSON.stringify({ error: 'read failed' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      }
      return undefined
    })
    await view.click(saveButton(view))
    assert.ok(view.toasts().some((text) => text.includes('模式已保存，但重新读取失败')))
    assert.equal(view.toasts().some((text) => text.includes('保存失败')), false)
    assert.ok(view.find('[aria-label="打开模式 review"]'), '已落盘的模式仍要在列表里')
    assert.doesNotMatch(view.container.textContent ?? '', /正在处理/)
  } finally {
    await view.unmount()
  }
})

test('5) 删除自定义模式：确认后走 DELETE，列表回落到剩余模式', async () => {
  const detailContract = {
    id: 'react-copy',
    description: '副本',
    capabilities: { model: { required: true } },
    organization: { kind: 'single' },
  }
  let deleted = false
  const view = await mountPanel((request) => {
    if (request.url === '/api/modes' && request.method === 'GET') {
      return new Response(JSON.stringify({
        modes: [
          { id: 'react', description: 'tool loop', builtin: true, routable: true },
          ...(deleted ? [] : [{ id: 'react-copy', description: '副本', builtin: false, routable: false }]),
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (request.url === '/api/modes/react-copy' && request.method === 'GET') {
      return new Response(JSON.stringify({
        mode: detailContract,
        builtin: false,
        content: '---\nid: react-copy\ncapabilities:\n  model:\n    required: true\norganization: single\n---\n',
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (request.url === '/api/modes/react-copy' && request.method === 'DELETE') {
      deleted = true
      return new Response(JSON.stringify({ deleted: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return undefined
  })
  try {
    await view.click(view.find('[aria-label="打开模式 react-copy"]')!)
    await view.click(view.button('删除'))
    assert.ok(view.calls.some((call) => call.url === '/api/modes/react-copy' && call.method === 'DELETE'))
    assert.equal(view.find('[aria-label="打开模式 react-copy"]'), null, '删除后列表不再包含它')
    assert.ok(view.find('[aria-label="打开模式 react"]'), '删除后回落到剩余模式')
  } finally {
    await view.unmount()
  }
})
