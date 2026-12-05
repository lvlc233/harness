/**
 * 预算面板的组件契约（jsdom + 真实 React 根）：
 *
 * 空态/加载/预算数字/超限提示/错误提示、设置与清除回调、非法输入不回调、
 * 原生可聚焦控件。真实请求与错误回滚由 budget-view.spec.ts 的 reducer 覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { SessionBudgetStatus, SessionBudgetView } from '@new-harness/client-ui-core/harness-runtime'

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

/** 一次渲染观察面。 */
interface PanelFixture {
  /** 重新渲染。 */
  readonly render: (props: {
    readonly view: SessionBudgetView | null
    readonly loading?: boolean
    readonly busy?: boolean
    readonly error?: string
    readonly onSave?: (budget: SessionBudgetStatus) => void
    readonly onClear?: () => void
  }) => Promise<void>
  /** 点击元素。 */
  readonly click: (element: Element) => Promise<void>
  /** 改输入框并触发 React 的 onChange。 */
  readonly change: (element: Element, value: string) => Promise<void>
  /** 清理。 */
  readonly unmount: () => Promise<void>
}

/**
 * 在 jsdom 上挂一个 BudgetPanel。
 * @returns 夹具。
 */
async function mountPanel(): Promise<PanelFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61093/' })
  const restoreGlobals = installGlobals(dom)
  const react = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { BudgetPanel } = await import('@new-harness/client-ui-settings/budget-panel')
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const { act, createElement } = react
  const render: PanelFixture['render'] = async (props) => {
    await act(async () => {
      root.render(createElement(BudgetPanel, {
        view: props.view,
        loading: props.loading ?? false,
        busy: props.busy ?? false,
        ...(props.error === undefined ? {} : { error: props.error }),
        onSave: props.onSave ?? (() => {}),
        onClear: props.onClear ?? (() => {}),
      }))
    })
  }
  return {
    render,
    click: async (element) => {
      await act(async () => {
        element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      })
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
 * 按 aria-label 取输入框。
 * @param label - 标签。
 * @returns 元素。
 */
function input(label: string): HTMLInputElement {
  const element = document.querySelector(`input[aria-label="${label}"]`)
  assert.ok(element instanceof HTMLElement, `缺少输入框 ${label}`)
  return element as HTMLInputElement
}

/**
 * 按文字取按钮。
 * @param text - 按钮文字。
 * @returns 元素。
 */
function button(text: string): HTMLButtonElement {
  const element = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === text)
  assert.ok(element !== undefined, `缺少按钮 ${text}`)
  return element as HTMLButtonElement
}

test('1) 加载中、未设置空态与清除按钮禁用', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({ view: null, loading: true })
    assert.match(document.body.textContent ?? '', /读取预算中/)

    await panel.render({ view: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }, loading: false })
    assert.match(document.body.textContent ?? '', /未设置/)
    assert.match(document.body.textContent ?? '', /不限制轮次/)
    assert.equal(button('清除预算').disabled, true)
    assert.equal(button('保存预算').disabled, false)
  } finally {
    await panel.unmount()
  }
})

test('2) 预算与用量用 formatTokens 展示；超限给出明确提示', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({
      view: {
        budget: { maxTotalTokens: 12000, maxInputTokens: 8000, maxOutputTokens: 4000 },
        usage: { inputTokens: 3456, outputTokens: 789, totalTokens: 4245 },
      },
      loading: false,
    })
    const text = document.body.textContent ?? ''
    assert.match(text, /12,000/)
    assert.match(text, /8,000/)
    assert.match(text, /4,000/)
    assert.match(text, /3,456/)
    assert.match(text, /789/)
    assert.match(text, /4,245/)
    assert.match(text, /剩余/)
    assert.match(text, /7,755/)
    assert.doesNotMatch(text, /已超预算/)

    await panel.render({
      view: {
        budget: { maxTotalTokens: 1000 },
        usage: { inputTokens: 900, outputTokens: 300, totalTokens: 1200 },
      },
      loading: false,
    })
    assert.match(document.body.textContent ?? '', /已超预算，下一轮会被拒绝/)
    assert.match(document.body.textContent ?? '', /total 1200\/1000/)
    assert.match(document.body.textContent ?? '', /已超出/)
    assert.match(document.body.textContent ?? '', /200/)
  } finally {
    await panel.unmount()
  }
})

test('3) 设置预算：合法输入回调规范化对象；非法输入不回调且显示字段错误', async () => {
  const panel = await mountPanel()
  try {
    const saved: SessionBudgetStatus[] = []
    await panel.render({
      view: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
      loading: false,
      onSave: (budget) => saved.push(budget),
    })
    await panel.change(input('maxTotalTokens'), '5000')
    await panel.change(input('maxInputTokens'), '2000')
    await panel.click(button('保存预算'))
    assert.deepEqual(saved, [{ maxTotalTokens: 5000, maxInputTokens: 2000 }])
    assert.doesNotMatch(document.body.textContent ?? '', /必须是正整数/)

    // 非法：total=0；只显示错误，不追加 onSave。
    await panel.change(input('maxTotalTokens'), '0')
    await panel.click(button('保存预算'))
    assert.equal(saved.length, 1)
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    assert.match(alerts.join('\n'), /maxTotalTokens 必须是正整数/)
    assert.equal(input('maxTotalTokens').getAttribute('aria-invalid'), 'true')
  } finally {
    await panel.unmount()
  }
})

test('4) 清除预算与请求错误就地显示', async () => {
  const panel = await mountPanel()
  try {
    let clears = 0
    await panel.render({
      view: { budget: { maxTotalTokens: 100 }, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
      loading: false,
      onClear: () => {
        clears += 1
      },
    })
    await panel.click(button('清除预算'))
    assert.equal(clears, 1)

    await panel.render({
      view: { budget: { maxTotalTokens: 100 }, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
      loading: false,
      error: 'budget.maxTotalTokens must be a positive integer',
    })
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    assert.match(alerts.join('\n'), /must be a positive integer/)
    // 错误只增加提示，不把已展示的预算清掉。
    assert.match(document.body.textContent ?? '', /100/)
  } finally {
    await panel.unmount()
  }
})

test('5) 控件是原生可聚焦元素', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({ view: null, loading: false })
    for (const tag of ['input', 'button']) {
      const elements = [...document.querySelectorAll(tag)]
      assert.ok(elements.length > 0, `应有 ${tag}`)
      for (const element of elements) {
        assert.ok(element instanceof HTMLElement)
        assert.notEqual((element as HTMLElement).tabIndex, -1)
      }
    }
  } finally {
    await panel.unmount()
  }
})
