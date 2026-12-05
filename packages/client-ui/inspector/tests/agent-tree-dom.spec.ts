/**
 * AgentTree 的组件契约（jsdom + 真实 React 根）：
 *
 * 层级渲染（aria-level/depth）、展开折叠、选中回调、空态、结构提示与原生可聚焦
 * 控件。样式与像素外观由页面验收覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { AgentTreeInput } from '../src/agent-tree.ts'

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

/** 组件夹具。 */
interface TreeFixture {
  /** 渲染一组 agents 与可选选中状态。 */
  readonly render: (agents: readonly AgentTreeInput[], options?: {
    readonly selectedId?: string
    readonly onSelect?: (childId: string) => void
  }) => Promise<void>
  /** 点击元素。 */
  readonly click: (element: Element) => Promise<void>
  /** 清理。 */
  readonly unmount: () => Promise<void>
}

/**
 * 在 jsdom 上挂一个 AgentTree。
 * @returns 夹具。
 */
async function mountTree(): Promise<TreeFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61093/' })
  const restoreGlobals = installGlobals(dom)
  const react = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { AgentTree } = await import('../src/agent-tree.tsx')
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const { act, createElement } = react
  return {
    render: async (agents, options = {}) => {
      await act(async () => {
        root.render(createElement(AgentTree, { agents, ...options }))
      })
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
      if (restoreReact === undefined) delete (globalThis as Record<string, unknown>).React
      else Object.defineProperty(globalThis, 'React', restoreReact)
      dom.window.close()
      restoreGlobals()
    },
  }
}

/** 一份两层的测试列表。 */
const AGENTS: readonly AgentTreeInput[] = [
  {
    childId: 'agent-8f3a9c1d2e4b5a6c7d8e9f0a1b2c3d4e',
    parentId: 'main',
    name: 'Root',
    depth: 1,
    preset: 'plan-execute',
  },
  { childId: 'child-beta', parentId: 'agent-8f3a9c1d2e4b5a6c7d8e9f0a1b2c3d4e', name: 'Beta', depth: 2 },
  { childId: 'child-alpha', parentId: 'agent-8f3a9c1d2e4b5a6c7d8e9f0a1b2c3d4e', name: 'Alpha', depth: 2, preset: 'react' },
]

/**
 * 取所有树节点。
 * @returns 节点数组。
 */
function items(): HTMLElement[] {
  return [...document.querySelectorAll('[role="treeitem"]')] as HTMLElement[]
}

/**
 * 按 aria-label 取按钮。
 * @param label - 标签。
 * @returns 按钮。
 */
function button(label: string): HTMLButtonElement {
  const element = document.querySelector(`button[aria-label="${label}"]`)
  assert.ok(element instanceof HTMLElement, `缺少按钮 ${label}`)
  return element as HTMLButtonElement
}

test('1) 层级、depth、preset 与 childId 截断都渲染出来', async () => {
  const tree = await mountTree()
  try {
    await tree.render(AGENTS)
    const rows = items()
    assert.equal(rows.length, 3)
    assert.deepEqual(rows.map((row) => row.getAttribute('aria-level')), ['1', '2', '2'])
    const text = document.body.textContent ?? ''
    assert.match(text, /Root/)
    assert.match(text, /Alpha/)
    assert.match(text, /Beta/)
    assert.match(text, /plan-execute/)
    assert.match(text, /react/)
    assert.match(text, /depth 1/)
    assert.match(text, /depth 2/)
    // childId 前 10 位 + 省略号；title 保留完整值。
    assert.match(text, /agent-8f3a…/)
    const truncated = [...document.querySelectorAll('[title]')].find((element) => element.getAttribute('title') === AGENTS[0]!.childId)
    assert.ok(truncated !== undefined)
  } finally {
    await tree.unmount()
  }
})

test('2) 折叠/展开只影响当前子树，按钮状态可读', async () => {
  const tree = await mountTree()
  try {
    await tree.render(AGENTS)
    const collapse = button('折叠 Root')
    assert.equal(collapse.getAttribute('aria-expanded'), 'true')
    await tree.click(collapse)
    assert.equal(items().length, 1)
    assert.equal(button('展开 Root').getAttribute('aria-expanded'), 'false')
    await tree.click(button('展开 Root'))
    assert.equal(items().length, 3)
  } finally {
    await tree.unmount()
  }
})

test('3) 选中回调与 aria-pressed', async () => {
  const tree = await mountTree()
  try {
    const selected: string[] = []
    await tree.render(AGENTS, {
      selectedId: 'child-alpha',
      onSelect: (childId) => selected.push(childId),
    })
    const alpha = button('选择 Alpha')
    assert.equal(alpha.getAttribute('aria-pressed'), 'true')
    await tree.click(button('选择 Beta'))
    assert.deepEqual(selected, ['child-beta'])
  } finally {
    await tree.unmount()
  }
})

test('4) 空态与结构提示', async () => {
  const tree = await mountTree()
  try {
    await tree.render([])
    assert.equal(items().length, 0)
    assert.match(document.body.textContent ?? '', /没有活跃子代理/)
    assert.equal(document.querySelector('[role="status"]')?.textContent, '没有活跃子代理')

    // 正常顶层根只有 orphan（父主 agent 不在列表）：不弹结构提示。
    await tree.render(AGENTS)
    assert.equal(document.querySelector('details'), null)

    // 重复 childId：显示结构提示。
    await tree.render([
      { childId: 'dup', parentId: 'main', name: 'First', depth: 1 },
      { childId: 'dup', parentId: 'main', name: 'Second', depth: 1 },
    ])
    assert.match(document.body.textContent ?? '', /结构提示（2）/)
    assert.match(document.body.textContent ?? '', /重复/)
  } finally {
    await tree.unmount()
  }
})

test('5) 交互控件是原生可聚焦 button', async () => {
  const tree = await mountTree()
  try {
    await tree.render(AGENTS, { onSelect: () => {} })
    const controls = [...document.querySelectorAll('button')]
    assert.ok(controls.length >= 3)
    for (const control of controls) {
      assert.ok(control instanceof HTMLElement)
      assert.notEqual((control as HTMLElement).tabIndex, -1)
    }
    for (const row of items()) {
      assert.equal(row.getAttribute('aria-expanded'), row.querySelector('ul') === null ? null : 'true')
    }
  } finally {
    await tree.unmount()
  }
})
