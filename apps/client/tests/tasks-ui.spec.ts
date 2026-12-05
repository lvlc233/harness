/**
 * 任务页容器与 core 数据层的集成契约（jsdom + 真实 React 根 + 假 fetch）：
 *
 * 1. 持久任务走 `GET /api/tasks`，和后台进程 `GET /api/jobs` 是两个独立读取；
 * 2. start/retry/cancel 分别打 `POST /api/tasks/<id>/{start|retry|cancel}`，
 *    409 等错误原样显示，不提示成功；
 * 3. `available=false` 是事实，不是“没有任务”；
 * 4. 后台进程 tab 显示 `/api/jobs` 的真实行，停止走 `/api/jobs/<id>/kill`。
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

/** 一次请求记录。 */
interface RecordedRequest {
  /** 方法。 */
  readonly method: string
  /** 路径。 */
  readonly path: string
}

/** 假后端。 */
interface FakeServer {
  readonly requests: RecordedRequest[]
  /** 回包。 */
  readonly handle: (method: string, path: string) => { status: number; body: unknown }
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
    server.requests.push({ method, path })
    const reply = server.handle(method, path)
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
  /** 刷新异步状态。 */
  readonly flush: (rounds?: number) => Promise<void>
  /** 点一下。 */
  readonly click: (element: Element) => Promise<void>
  /** 清理。 */
  readonly unmount: () => Promise<void>
}

/**
 * 在 jsdom 上挂 TasksView（容器）。
 * @returns 夹具。
 */
async function mountPage(): Promise<PageFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61093/' })
  const restoreGlobals = installGlobals(dom)
  const react = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useUIStore } = await import('@new-harness/client-ui-core/store')
  // 同一进程里多个用例共享 store，先把上一条 toast/进程列表清掉。
  useUIStore.setState({ toasts: [], jobs: [], jobsLoaded: false, jobsError: undefined, activeSessionId: '' })
  const { TasksView } = await import('../../../packages/client-ui/tasks/src/TasksView.tsx')
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const { act, createElement } = react
  await act(async () => {
    root.render(createElement(TasksView))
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

/**
 * 取包含某标题的卡片。
 * @param title - 卡片标题。
 * @returns 卡片。
 */
function cardOf(title: string): HTMLElement {
  const element = [...document.querySelectorAll<HTMLElement>('.job-card')].find(
    (card) => (card.textContent ?? '').includes(title),
  )
  assert.ok(element !== undefined, `缺少卡片 ${title}`)
  return element
}

/**
 * 取 tab。
 * @param label - tab 文本片段。
 * @returns 按钮。
 */
function tab(label: string): HTMLButtonElement {
  const element = [...document.querySelectorAll('.view-tabs button')].find(
    (candidate) => (candidate.textContent ?? '').includes(label),
  )
  assert.ok(element !== undefined, `缺少 tab ${label}`)
  return element as HTMLButtonElement
}

/**
 * 取卡片里的某个动作按钮。
 * @param title - 卡片标题。
 * @param text - 按钮文字。
 * @returns 按钮。
 */
function actionInCard(title: string, text: string): HTMLElement {
  const target = [...cardOf(title).querySelectorAll<HTMLElement>('button')].find(
    (candidate) => candidate.textContent?.trim() === text,
  )
  assert.ok(target !== undefined, `卡片 ${title} 缺少按钮 ${text}`)
  return target
}

/** 一个 pending 任务行。 */
const pendingTask = {
  id: 't1',
  kind: 'shell',
  title: '等待的任务',
  instruction: 'echo done',
  status: 'pending',
  attempts: 0,
  history: [],
  createdAt: 1,
  updatedAt: 2,
} as const

test('1) 持久任务来自 /api/tasks，start 走 POST 并显示服务端结算后的状态', async () => {
  let started = false
  const server: FakeServer = {
    requests: [],
    handle: (method, path) => {
      if (method === 'POST' && path === '/api/tasks/t1/start') {
        started = true
        return { status: 200, body: { task: { ...pendingTask, status: 'running', attempts: 1 } } }
      }
      if (path === '/api/jobs') return { status: 200, body: { schemaVersion: 1, available: true, jobs: [] } }
      return {
        status: 200,
        body: {
          schemaVersion: 1,
          available: true,
          tasks: [started ? { ...pendingTask, status: 'running', attempts: 1 } : pendingTask],
        },
      }
    },
  }
  const restoreFetch = stubFetch(server)
  const page = await mountPage()
  try {
    assert.match(document.body.textContent ?? '', /等待的任务/)
    assert.match(document.body.textContent ?? '', /等待启动/)
    await page.click(actionInCard('等待的任务', '启动'))
    await page.flush()
    assert.ok(server.requests.some((request) => request.method === 'POST' && request.path === '/api/tasks/t1/start'))
    assert.match(cardOf('等待的任务').textContent ?? '', /运行中/)
    const { useUIStore } = await import('@new-harness/client-ui-core/store')
    assert.equal(useUIStore.getState().toasts.some((toast) => toast.text === '持久任务已启动'), true)
  } finally {
    await page.unmount()
    restoreFetch()
  }
})

test('2) retry/cancel 分别打对应路由', async () => {
  const failedTask = {
    ...pendingTask,
    id: 't2',
    title: '失败的任务',
    status: 'failed',
    attempts: 2,
    error: 'exit 1',
  }
  const runningTask = { ...pendingTask, id: 't3', title: '运行的任务', status: 'running', attempts: 1 }
  const server: FakeServer = {
    requests: [],
    handle: (method, path) => {
      if (path === '/api/jobs') return { status: 200, body: { schemaVersion: 1, available: true, jobs: [] } }
      if (method === 'POST' && path === '/api/tasks/t2/retry') return { status: 200, body: { task: { ...failedTask, status: 'running', attempts: 3 } } }
      if (method === 'POST' && path === '/api/tasks/t3/cancel') return { status: 200, body: { task: { ...runningTask, status: 'cancelled' } } }
      return { status: 200, body: { schemaVersion: 1, available: true, tasks: [failedTask, runningTask] } }
    },
  }
  const restoreFetch = stubFetch(server)
  const page = await mountPage()
  try {
    await page.click(actionInCard('失败的任务', '重试'))
    await page.flush()
    await page.click(actionInCard('运行的任务', '取消'))
    await page.flush()
    assert.ok(server.requests.some((request) => request.method === 'POST' && request.path === '/api/tasks/t2/retry'))
    assert.ok(server.requests.some((request) => request.method === 'POST' && request.path === '/api/tasks/t3/cancel'))
  } finally {
    await page.unmount()
    restoreFetch()
  }
})

test('3) 409 原样显示为错误，不提示成功', async () => {
  const server: FakeServer = {
    requests: [],
    handle: (method, path) => {
      if (method === 'POST' && path === '/api/tasks/t1/start') {
        return { status: 409, body: { error: 'task t1 is not pending' } }
      }
      if (path === '/api/jobs') return { status: 200, body: { schemaVersion: 1, available: true, jobs: [] } }
      return { status: 200, body: { schemaVersion: 1, available: true, tasks: [pendingTask] } }
    },
  }
  const restoreFetch = stubFetch(server)
  const page = await mountPage()
  try {
    await page.click(actionInCard('等待的任务', '启动'))
    await page.flush()
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    assert.match(alerts.join('\n'), /任务操作失败：task t1 is not pending/)
    const { useUIStore } = await import('@new-harness/client-ui-core/store')
    const toasts = useUIStore.getState().toasts.map((toast) => toast.text)
    assert.equal(toasts.some((toast) => toast === '持久任务已启动'), false)
  } finally {
    await page.unmount()
    restoreFetch()
  }
})

test('4) available=false 是事实空态；读取失败显示错误', async () => {
  let available = false
  const server: FakeServer = {
    requests: [],
    handle: (path) => {
      if (path === '/api/jobs') return { status: 200, body: { schemaVersion: 1, available: true, jobs: [] } }
      if (available) return { status: 500, body: { error: 'tasks journal unreadable' } }
      return { status: 200, body: { schemaVersion: 1, available: false, tasks: [] } }
    },
  }
  const restoreFetch = stubFetch(server)
  const page = await mountPage()
  try {
    assert.match(document.body.textContent ?? '', /没有挂载持久任务库/)
    assert.equal((document.body.textContent ?? '').includes('当前会话还没有持久任务'), false)

    available = true
    await page.click(button('刷新'))
    await page.flush()
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    assert.match(alerts.join('\n'), /持久任务读取失败：tasks journal unreadable/)
  } finally {
    await page.unmount()
    restoreFetch()
  }
})

test('5) 后台进程 tab 显示 /api/jobs 真实行，停止走 /api/jobs/<id>/kill', async () => {
  const runningJob = {
    id: 'j1',
    kind: 'shell',
    label: '运行中的进程',
    status: 'running',
    startedAt: 1,
    live: true,
    outputBytes: 12,
  }
  const server: FakeServer = {
    requests: [],
    handle: (method, path) => {
      if (method === 'POST' && path === '/api/jobs/j1/kill') {
        return { status: 200, body: { outcome: 'requested', job: { ...runningJob, status: 'killed', live: false } } }
      }
      if (path === '/api/jobs') return { status: 200, body: { schemaVersion: 1, available: true, jobs: [runningJob] } }
      return { status: 200, body: { schemaVersion: 1, available: true, tasks: [] } }
    },
  }
  const restoreFetch = stubFetch(server)
  const page = await mountPage()
  try {
    await page.click(tab('后台进程'))
    await page.flush()
    assert.match(document.body.textContent ?? '', /运行中的进程/)
    const stop = [...cardOf('运行中的进程').querySelectorAll('button')].find(
      (candidate) => candidate.getAttribute('title') === '停止进程',
    )
    assert.ok(stop !== undefined)
    await page.click(stop)
    await page.flush()
    assert.ok(server.requests.some((request) => request.method === 'POST' && request.path === '/api/jobs/j1/kill'))
  } finally {
    await page.unmount()
    restoreFetch()
  }
})
