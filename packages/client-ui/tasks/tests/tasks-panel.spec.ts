/**
 * 任务页展示组件的契约（jsdom + 真实 React 根）：
 *
 * 1. 持久任务（tasks）与后台进程（jobs）是两个 tab、两种空态与两种错误，
 *    不能把 jobs 说成“全部任务”；
 * 2. 任务动作按状态出现：pending 可启动/取消，running 可取消，
 *    failed/interrupted/cancelled 可重试，completed 没有动作；
 * 3. 展开行显示真实指令、错误/结果与 attempt 历史；
 * 4. 后端没挂任务库（available=false）是事实空态，不是“没有任务”；
 * 5. jobs 的停止按钮只出现在 live 且运行中的行；历史行只能读生命周期事实。
 *
 * 不发真实请求：数据层由 `tasks-ui.spec.ts` 覆盖。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { Job } from '@new-harness/client-ui-core/types'
import type { TaskViewRow } from '../src/task-view.ts'

/** 需要在 jsdom 上挂到 globalThis 的 DOM 名字。 */
const DOM_GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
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
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, {
      value: key === 'window' ? dom.window : view[key],
      configurable: true,
      writable: true,
    })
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

/** 动作记录。 */
interface Actions {
  start: string[]
  retry: string[]
  cancel: string[]
  kill: string[]
  refresh: number
}

/** 一次渲染的观察面。 */
interface PanelFixture {
  /** 渲染。 */
  readonly render: (props: {
    readonly tasks?: readonly TaskViewRow[]
    readonly tasksLoading?: boolean
    readonly tasksError?: string
    readonly tasksAvailable?: boolean
    readonly jobs?: readonly Job[]
    readonly jobsLoading?: boolean
    readonly jobsError?: string
    readonly busyKey?: string
    readonly actionError?: string
  }) => Promise<void>
  /** 动作记录。 */
  readonly actions: Actions
  /** 点一下元素。 */
  readonly click: (element: Element) => Promise<void>
  /** 清理。 */
  readonly unmount: () => Promise<void>
}

/**
 * 在 jsdom 上挂一个 TasksPanel。
 * @returns 夹具。
 */
async function mountPanel(): Promise<PanelFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61093/' })
  const restoreGlobals = installGlobals(dom)
  const react = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { TasksPanel } = await import('../src/TasksPanel.tsx')
  // tsx 用 classic JSX 转换，组件在运行时读全局 React；渲染前挂上、卸载时还原。
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const { act, createElement } = react
  const actions: Actions = { start: [], retry: [], cancel: [], kill: [], refresh: 0 }
  const render: PanelFixture['render'] = async (props) => {
    await act(async () => {
      root.render(createElement(TasksPanel, {
        tasks: props.tasks ?? [],
        tasksLoading: props.tasksLoading ?? false,
        ...(props.tasksError === undefined ? {} : { tasksError: props.tasksError }),
        tasksAvailable: props.tasksAvailable ?? true,
        jobs: props.jobs ?? [],
        jobsLoading: props.jobsLoading ?? false,
        ...(props.jobsError === undefined ? {} : { jobsError: props.jobsError }),
        ...(props.busyKey === undefined ? {} : { busyKey: props.busyKey }),
        ...(props.actionError === undefined ? {} : { actionError: props.actionError }),
        onRefresh: () => {
          actions.refresh += 1
        },
        onStartTask: (id: string) => actions.start.push(id),
        onRetryTask: (id: string) => actions.retry.push(id),
        onCancelTask: (id: string) => actions.cancel.push(id),
        onKillJob: (id: string) => actions.kill.push(id),
        onReadJobOutput: async () => {
          throw new Error('not used')
        },
      }))
    })
  }
  return {
    render,
    actions,
    click: async (element) => {
      await act(async () => {
        element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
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

/**
 * 取包含某标题的卡片。
 * @param title - 卡片标题。
 * @returns 卡片元素。
 */
function cardOf(title: string): HTMLElement {
  const element = [...document.querySelectorAll<HTMLElement>('.job-card')].find(
    (card) => (card.textContent ?? '').includes(title),
  )
  assert.ok(element !== undefined, `缺少卡片 ${title}`)
  return element
}

/**
 * 取某个 tab 按钮。
 * @param label - tab 文字前缀。
 * @returns 按钮。
 */
function tab(label: string): HTMLButtonElement {
  const element = [...document.querySelectorAll('.view-tabs button')].find(
    (candidate) => (candidate.textContent ?? '').includes(label),
  )
  assert.ok(element !== undefined, `缺少 tab ${label}`)
  return element as HTMLButtonElement
}

/** 造一个任务行。 */
function task(overrides: Partial<TaskViewRow> = {}): TaskViewRow {
  return {
    id: 'task-1',
    kind: 'shell',
    title: '示例任务',
    instruction: 'echo done',
    status: 'pending',
    attempts: 0,
    history: [],
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  }
}

/** 造一个后台进程行。 */
function job(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    kind: 'shell',
    label: '示例进程',
    status: 'running',
    startedAt: 1,
    live: true,
    ...overrides,
  }
}

test('1) 默认是持久任务 tab；两个 tab 的空态互相独立', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({ tasks: [], jobs: [] })
    const text = document.body.textContent ?? ''
    assert.match(text, /持久任务/)
    assert.match(text, /后台进程/)
    assert.match(text, /当前会话还没有持久任务/)
    assert.equal(text.includes('当前会话还没有后台进程'), false)
    assert.match(text, /持久任务（tasks）记录在 <home>\/tasks/)
  } finally {
    await panel.unmount()
  }
})

test('2) 任务动作按状态出现：pending 启动/取消，running 取消，failed/history 重试', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({
      tasks: [
        task({ id: 'a', title: '等待的任务', status: 'pending' }),
        task({ id: 'b', title: '运行的任务', status: 'running', attempts: 1 }),
        task({ id: 'c', title: '失败的任务', status: 'failed', attempts: 2, error: 'exit 1' }),
        task({ id: 'd', title: '完成的任务', status: 'completed', attempts: 1 }),
      ],
    })
    assert.match(cardOf('等待的任务').textContent ?? '', /等待启动/)
    assert.match(cardOf('等待的任务').textContent ?? '', /attempts 0/)
    assert.match(cardOf('运行的任务').textContent ?? '', /运行中/)
    assert.match(cardOf('失败的任务').textContent ?? '', /失败/)
    assert.match(cardOf('完成的任务').textContent ?? '', /已完成/)

    await panel.click([...cardOf('等待的任务').querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === '启动')!)
    await panel.click([...cardOf('等待的任务').querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === '取消')!)
    await panel.click([...cardOf('失败的任务').querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === '重试')!)
    assert.deepEqual(panel.actions.start, ['a'])
    assert.deepEqual(panel.actions.cancel, ['a'])
    assert.deepEqual(panel.actions.retry, ['c'])

    const completedActions = [...cardOf('完成的任务').querySelectorAll('button')]
      .map((candidate) => candidate.textContent?.trim())
      .filter((text) => text === '启动' || text === '重试' || text === '取消')
    assert.deepEqual(completedActions, [])
  } finally {
    await panel.unmount()
  }
})

test('3) 展开行显示真实指令、错误与 attempt 历史', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({
      tasks: [task({
        id: 'a',
        title: '失败的任务',
        status: 'failed',
        attempts: 1,
        instruction: 'npm run build',
        error: 'exit 1',
        history: [{ attempt: 1, status: 'failed', jobId: 'job-9', error: 'exit 1' }],
      })],
    })
    assert.equal((document.body.textContent ?? '').includes('npm run build'), false)
    await panel.click([...document.querySelectorAll('button')].find((candidate) => candidate.getAttribute('aria-label') === '展开任务 失败的任务')!)
    const text = document.body.textContent ?? ''
    assert.match(text, /npm run build/)
    assert.match(text, /attempt 历史/)
    assert.match(text, /#1 · failed · job job-9 · exit 1/)
    assert.match(text, /id a/)
  } finally {
    await panel.unmount()
  }
})

test('4) available=false 与读取失败是两个不同的真实状态', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({ tasks: [], tasksAvailable: false })
    assert.match(document.body.textContent ?? '', /没有挂载持久任务库/)
    assert.equal((document.body.textContent ?? '').includes('当前会话还没有持久任务'), false)

    await panel.render({ tasks: [], tasksAvailable: true, tasksError: '无法连接本地 Harness 服务' })
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    assert.match(alerts.join('\n'), /持久任务读取失败：无法连接本地 Harness 服务/)
  } finally {
    await panel.unmount()
  }
})

test('5) 后台进程 tab：运行中可停止，历史行只显示生命周期事实', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({
      tasks: [],
      jobs: [
        job({ id: 'job-1', label: '运行中的进程', status: 'running', live: true }),
        job({ id: 'job-2', label: '历史进程', status: 'unknown', live: false }),
        job({ id: 'job-3', label: '失败的历史进程', status: 'failed', live: false, detail: 'exit 2' }),
      ],
    })
    await panel.click(tab('后台进程'))
    const text = document.body.textContent ?? ''
    assert.match(text, /运行中的进程/)
    assert.match(text, /历史进程/)
    assert.match(text, /失败的历史进程/)
    assert.match(text, /日志里只有 job\/start、没有 job\/end/)
    assert.match(text, /只有会话记录里的生命周期事件，没有输出环/)

    const stopButtons = [...cardOf('运行中的进程').querySelectorAll('button')].filter(
      (candidate) => candidate.getAttribute('title') === '停止进程',
    )
    assert.equal(stopButtons.length, 1)
    await panel.click(stopButtons[0]!)
    assert.deepEqual(panel.actions.kill, ['job-1'])
    assert.equal(cardOf('历史进程').querySelectorAll('button[title="停止进程"]').length, 0)
  } finally {
    await panel.unmount()
  }
})

test('6) jobs 读取中/失败与任务失败互不影响', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({ tasks: [task()], jobs: [], jobsLoading: true })
    await panel.click(tab('后台进程'))
    assert.match(document.body.textContent ?? '', /正在读取后台进程…/)

    await panel.render({ tasks: [task()], tasksError: 'tasks down', jobs: [], jobsError: 'jobs down' })
    // 当前在 jobs tab：只显示 jobs 的错误。
    assert.match(document.body.textContent ?? '', /后台进程读取失败：jobs down/)
    assert.equal((document.body.textContent ?? '').includes('持久任务读取失败'), false)
  } finally {
    await panel.unmount()
  }
})
