/**
 * 插件页容器与 core 数据层的集成契约（jsdom + 真实 React 根 + 假 fetch）：
 *
 * 1. 页面读 `GET /api/plugins`，按真实行渲染 name/version/kind/status/依赖与
 *    权限声明（“安装契约，不是安全边界”）；
 * 2. 安装打 `POST /api/plugins/install { path }`；失败原样显示且不提示成功；
 * 3. 启停分别打 `/api/plugins/disable|enable`，删除打 `/api/plugins/remove`；
 * 4. 列表读取失败显示错误而不是空列表。
 *
 * 这里只断言协议与可观测行为，不测像素。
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

/** 一次记录下来的请求。 */
interface RecordedRequest {
  /** 方法。 */
  readonly method: string
  /** 路径。 */
  readonly path: string
  /** 请求体文本。 */
  readonly body?: string
}

/** 假后端：按方法与路径回包，并记录全部请求。 */
interface FakeServer {
  readonly requests: RecordedRequest[]
  /** 处理一条请求。 */
  readonly handle: (method: string, path: string, body: string | undefined, server: FakeServer) => {
    status: number
    body: unknown
  }
}

/**
 * 安装假 fetch。
 * @param server - 假后端。
 * @returns 还原函数。
 */
function stubFetch(server: FakeServer): () => void {
  const previous = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? init.body : undefined
    server.requests.push({ method, path, ...(body === undefined ? {} : { body }) })
    const reply = server.handle(method, path, body, server)
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return () => {
    globalThis.fetch = previous
  }
}

/** 渲染夹具。 */
interface PageFixture {
  /** 刷新一帧异步状态。 */
  readonly flush: (rounds?: number) => Promise<void>
  /** 点一下元素。 */
  readonly click: (element: Element) => Promise<void>
  /** 改输入框。 */
  readonly change: (element: Element, value: string) => Promise<void>
  /** 清理。 */
  readonly unmount: () => Promise<void>
}

/**
 * 在 jsdom 上挂 ExtensionsView（容器）。
 * @returns 夹具。
 */
async function mountPage(): Promise<PageFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61093/' })
  const restoreGlobals = installGlobals(dom)
  const react = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { ExtensionsView } = await import('../../../packages/client-ui/extensions/src/ExtensionsView.tsx')
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const { act, createElement } = react
  await act(async () => {
    root.render(createElement(ExtensionsView))
  })
  const flush = async (rounds = 4): Promise<void> => {
    for (let index = 0; index < rounds; index += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
  }
  await flush()
  return {
    flush,
    click: async (element) => {
      await act(async () => {
        element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      })
      await flush(2)
    },
    change: async (element, value) => {
      await act(async () => {
        const control = element as HTMLInputElement
        const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set
        setter?.call(control, value)
        control.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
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

/**
 * 按文字取按钮。
 * @param text - 按钮文字。
 * @returns 按钮。
 */
function button(text: string): HTMLButtonElement {
  const element = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === text)
  assert.ok(element !== undefined, `缺少按钮 ${text}`)
  return element as HTMLButtonElement
}

/** 一个插件包行。 */
const alphaRow = {
  name: 'alpha',
  version: '1.2.0',
  status: 'loaded',
  kind: 'package',
  description: '示例插件',
  dependencies: { beta: '^1.0.0' },
  permissions: { tools: ['alpha_lookup'] },
} as const

test('1) 页面读 /api/plugins 并按真实行渲染权限声明', async () => {
  const server: FakeServer = {
    requests: [],
    handle: () => ({ status: 200, body: { plugins: [alphaRow] } }),
  }
  const restoreFetch = stubFetch(server)
  const page = await mountPage()
  try {
    const text = document.body.textContent ?? ''
    assert.match(text, /alpha/)
    assert.match(text, /v1\.2\.0/)
    assert.match(text, /依赖：beta@\^1\.0\.0/)
    assert.match(text, /权限声明（安装契约，不是安全边界）/)
    assert.match(text, /alpha_lookup/)
    assert.ok(server.requests.some((request) => request.method === 'GET' && request.path === '/api/plugins'))
  } finally {
    await page.unmount()
    restoreFetch()
  }
})

test('2) 安装失败原样显示，不提示成功', async () => {
  const server: FakeServer = {
    requests: [],
    handle: (method, path) => {
      if (method === 'GET' && path === '/api/plugins') return { status: 200, body: { plugins: [] } }
      return { status: 400, body: { error: 'plugin.json: "permissions" must be an object with a "tools" array' } }
    },
  }
  const restoreFetch = stubFetch(server)
  const page = await mountPage()
  try {
    await page.change(document.querySelector('[aria-label="本地插件目录"]') as Element, 'G:\\plugins\\broken')
    await page.click(button('安装'))
    await page.flush()
    const text = document.body.textContent ?? ''
    assert.match(text, /插件操作失败：plugin\.json: "permissions"/)
    const posts = server.requests.filter((request) => request.method === 'POST' && request.path === '/api/plugins/install')
    assert.equal(posts.length, 1)
    assert.deepEqual(JSON.parse(posts[0]!.body ?? '{}'), { path: 'G:\\plugins\\broken' })
    const { useUIStore } = await import('@new-harness/client-ui-core/store')
    const toasts = useUIStore.getState().toasts.map((toast) => toast.text)
    assert.equal(toasts.some((toast) => /已安装/.test(toast)), false)
  } finally {
    await page.unmount()
    restoreFetch()
  }
})

test('3) 安装成功才提示成功，并刷新列表', async () => {
  let installed = false
  const server: FakeServer = {
    requests: [],
    handle: (method, path) => {
      if (method === 'POST' && path === '/api/plugins/install') {
        installed = true
        return { status: 200, body: { plugin: alphaRow } }
      }
      return { status: 200, body: { plugins: installed ? [alphaRow] : [] } }
    },
  }
  const restoreFetch = stubFetch(server)
  const page = await mountPage()
  try {
    assert.match(document.body.textContent ?? '', /没有发现插件/)
    await page.change(document.querySelector('[aria-label="本地插件目录"]') as Element, 'G:\\plugins\\alpha')
    await page.click(button('安装'))
    await page.flush()
    assert.match(document.body.textContent ?? '', /alpha/)
    const { useUIStore } = await import('@new-harness/client-ui-core/store')
    const toasts = useUIStore.getState().toasts.map((toast) => toast.text)
    assert.equal(toasts.some((toast) => toast === '插件已安装'), true)
    const gets = server.requests.filter((request) => request.method === 'GET' && request.path === '/api/plugins')
    assert.ok(gets.length >= 2, '安装成功后应重新读取列表')
  } finally {
    await page.unmount()
    restoreFetch()
  }
})

test('4) 禁用/启用/删除分别打对应路由并刷新', async () => {
  let row: Record<string, unknown> = { ...alphaRow }
  const server: FakeServer = {
    requests: [],
    handle: (method, path) => {
      if (method === 'POST' && path === '/api/plugins/disable') {
        row = { ...alphaRow, status: 'disabled' }
        return { status: 200, body: {} }
      }
      if (method === 'POST' && path === '/api/plugins/enable') {
        row = { ...alphaRow, status: 'loaded' }
        return { status: 200, body: {} }
      }
      if (method === 'POST' && path === '/api/plugins/remove') {
        row = {}
        return { status: 200, body: { removed: true } }
      }
      return { status: 200, body: { plugins: Object.keys(row).length === 0 ? [] : [row] } }
    },
  }
  const restoreFetch = stubFetch(server)
  const page = await mountPage()
  try {
    await page.click(button('禁用'))
    await page.flush()
    assert.match(document.body.textContent ?? '', /已禁用/)
    assert.deepEqual(
      server.requests.filter((request) => request.path === '/api/plugins/disable').map((request) => JSON.parse(request.body ?? '{}')),
      [{ name: 'alpha' }],
    )

    await page.click(button('启用'))
    await page.flush()
    assert.match(document.body.textContent ?? '', /已加载/)
    assert.equal(server.requests.filter((request) => request.path === '/api/plugins/enable').length, 1)

    await page.click(document.querySelector('[aria-label="删除插件 alpha"]') as Element)
    await page.flush()
    await page.click(button('确认删除'))
    await page.flush()
    assert.equal(server.requests.filter((request) => request.path === '/api/plugins/remove').length, 1)
    assert.match(document.body.textContent ?? '', /没有发现插件/)
  } finally {
    await page.unmount()
    restoreFetch()
  }
})

test('5) 列表读取失败显示错误并保留重试入口', async () => {
  const server: FakeServer = {
    requests: [],
    handle: () => ({ status: 500, body: { error: 'plugin loader crashed' } }),
  }
  const restoreFetch = stubFetch(server)
  const page = await mountPage()
  try {
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    assert.match(alerts.join('\n'), /插件列表读取失败：plugin loader crashed/)
    assert.equal((document.body.textContent ?? '').includes('没有发现插件'), false)
    await page.click(button('重试'))
    await page.flush()
    assert.ok(server.requests.filter((request) => request.path === '/api/plugins').length >= 2)
  } finally {
    await page.unmount()
    restoreFetch()
  }
})
