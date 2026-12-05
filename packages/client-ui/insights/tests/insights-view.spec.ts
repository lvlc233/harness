/**
 * 用量页的契约（jsdom + 真实 React 根 + 假 fetch）：
 *
 * 1. 数据只来自 `GET /api/usage`；读取中显示 loading，失败显示错误；
 * 2. 没有带 usage 的调用时是空态，不是零成本表；
 * 3. 没有价格表时只报 token 与 unknownCalls，不伪造金额；
 * 4. 刷新按钮重新请求，不拿旧数据冒充新数据。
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

/** 假后端回包。 */
interface Reply {
  /** HTTP 状态。 */
  readonly status: number
  /** JSON 体。 */
  readonly body: unknown
}

/** 渲染夹具。 */
interface PageFixture {
  /** 请求次数。 */
  readonly requests: number
  /** 放行被 defer 的首次请求。 */
  readonly release: () => void
  /** 刷新异步状态。 */
  readonly flush: (rounds?: number) => Promise<void>
  /** 点一下。 */
  readonly click: (element: Element) => Promise<void>
  /** 清理。 */
  readonly unmount: () => Promise<void>
}

/**
 * 在 jsdom 上挂 InsightsView；active 会话由 store 提供。
 * @param reply - `/api/usage` 的回包函数。
 * @param defer - 为 true 时第一次请求挂起，直到夹具 `release()`。
 * @returns 夹具。
 */
async function mountPage(reply: () => Reply, defer = false): Promise<PageFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61093/' })
  const restoreGlobals = installGlobals(dom)
  const previousFetch = globalThis.fetch
  let requests = 0
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
    assert.equal(path, '/api/usage')
    requests += 1
    if (defer) await gate
    const value = reply()
    return new Response(JSON.stringify(value.body), {
      status: value.status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  const react = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useUIStore } = await import('@new-harness/client-ui-core/store')
  useUIStore.setState({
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
  const { InsightsView } = await import('../src/InsightsView.tsx')
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const { act, createElement } = react
  await act(async () => {
    root.render(createElement(InsightsView))
  })
  return {
    get requests() {
      return requests
    },
    release: () => release?.(),
    flush: async (rounds = 3) => {
      for (let index = 0; index < rounds; index += 1) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
      }
    },
    click: async (element) => {
      await act(async () => {
        element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      })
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

/** 一份带价格的真实用量载荷。 */
const pricedUsage = {
  schemaVersion: 1,
  sessionId: 'session-test',
  calls: 2,
  inputTokens: 1200,
  outputTokens: 300,
  currency: 'USD',
  total: 0.0034,
  models: [
    { model: 'deepseek-chat', calls: 2, inputTokens: 1200, outputTokens: 300, total: 0.0034 },
  ],
  unknownCalls: 0,
} as const

test('1) 读取中显示 loading，成功后显示真实 token 与成本', async () => {
  const page = await mountPage(() => ({ status: 200, body: pricedUsage }), true)
  try {
    assert.match(document.body.textContent ?? '', /正在读取用量…/)
    page.release()
    await page.flush()
    const text = document.body.textContent ?? ''
    assert.match(text, /2 次模型调用/)
    assert.match(text, /1,200/)
    assert.match(text, /300/)
    assert.match(text, /deepseek-chat/)
    assert.match(text, /合计/)
    assert.equal(text.includes('正在读取用量…'), false)
  } finally {
    await page.unmount()
  }
})

test('2) 没有带 usage 的调用时是空态，不是零成本表', async () => {
  const page = await mountPage(() => ({
    status: 200,
    body: { schemaVersion: 1, sessionId: 'session-test', calls: 0, inputTokens: 0, outputTokens: 0, models: [], unknownCalls: 0 },
  }))
  try {
    await page.flush()
    const text = document.body.textContent ?? ''
    assert.match(text, /当前会话还没有带 usage 的模型调用/)
    assert.equal(document.querySelector('table'), null)
    assert.equal(text.includes('合计'), false)
  } finally {
    await page.unmount()
  }
})

test('3) 没有价格表时只报未知成本与 unknownCalls，不伪造金额', async () => {
  const page = await mountPage(() => ({
    status: 200,
    body: {
      schemaVersion: 1,
      sessionId: 'session-test',
      calls: 3,
      inputTokens: 900,
      outputTokens: 100,
      models: [{ model: 'local-model', calls: 3, inputTokens: 900, outputTokens: 100 }],
      unknownCalls: 3,
    },
  }))
  try {
    await page.flush()
    const text = document.body.textContent ?? ''
    assert.match(text, /3 次调用无价格/)
    assert.match(text, /未知成本/)
    // 没有价格时不出现金额符号或伪造的 0。
    assert.equal(text.includes('$'), false)
    assert.equal(/[¥￥€]\s*0(?:\.0+)?/.test(text), false)
  } finally {
    await page.unmount()
  }
})

test('4) 读取失败显示错误，刷新重新请求', async () => {
  let fail = true
  const page = await mountPage(() => (fail
    ? { status: 500, body: { error: 'usage unavailable' } }
    : { status: 200, body: pricedUsage }))
  try {
    await page.flush()
    let alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    assert.match(alerts.join('\n'), /用量读取失败：usage unavailable/)

    fail = false
    await page.click(button('刷新'))
    await page.flush()
    assert.equal(page.requests, 2)
    assert.match(document.body.textContent ?? '', /deepseek-chat/)
    alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    assert.equal(alerts.some((text) => text.includes('用量读取失败')), false)
  } finally {
    await page.unmount()
  }
})
