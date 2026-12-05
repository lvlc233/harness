/**
 * 结构化模式编辑器的组件契约（jsdom + 真实 React 根）：
 *
 * 节点卡片按草稿渲染、添加/下移/切 kind 会回传正确草稿、字段错误与图预览可见，
 * 控件都是原生可聚焦元素。样式与像素外观由页面验收覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import {
  addNode,
  analyzeModeDraft,
  parseModeDraft,
  setNodeKind,
} from '@new-harness/client-ui-core/mode-editor'
import type { ModeDraft } from '@new-harness/client-ui-core/mode-editor'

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

/** 编辑器测试夹具。 */
interface EditorFixture {
  /** 当前草稿（每次 onChange 后更新）。 */
  readonly current: () => ModeDraft
  /** 渲染一次草稿。 */
  readonly render: (draft: ModeDraft) => Promise<void>
  /** 点击一个元素。 */
  readonly click: (element: Element) => Promise<void>
  /** 改一个控件的值并触发 change。 */
  readonly change: (element: Element, value: string) => Promise<void>
  /** 清理。 */
  readonly unmount: () => Promise<void>
}

/**
 * 在 jsdom 上挂一个受控的 ModeEditor。
 * @returns 夹具。
 */
async function mountEditor(): Promise<EditorFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61093/' })
  const restoreGlobals = installGlobals(dom)
  const react = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { ModeEditor } = await import('@new-harness/client-ui-settings/mode-editor')
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const { act, createElement } = react
  let current = parseModeDraft('fixture', '')
  const render = async (draft: ModeDraft): Promise<void> => {
    current = draft
    await act(async () => {
      root.render(createElement(ModeEditor, {
        draft,
        analysis: analyzeModeDraft(draft),
        onChange: (next: ModeDraft) => {
          void render(next)
        },
      }))
    })
  }
  return {
    current: () => current,
    render,
    click: async (element: Element): Promise<void> => {
      await act(async () => {
        element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      })
      // onChange 链里的 render 是异步 act；再清一次微任务，保证 DOM 已更新。
      await act(async () => {
        await Promise.resolve()
      })
    },
    change: async (element: Element, value: string): Promise<void> => {
      const control = element as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          control instanceof dom.window.HTMLSelectElement ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype,
          'value',
        )?.set
        setter?.call(control, value)
        control.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
        control.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      })
      await act(async () => {
        await Promise.resolve()
      })
    },
    unmount: async (): Promise<void> => {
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

/** think-gate 的原始文本。 */
const THINK_GATE = `---
description: 先过一道思考门
skeleton:
  - id: gate
    gate:
      prompt: Decide whether this task needs tools.
      routes:
        act: work
        answer: done
  - id: work
    react: {}
  - id: done
    stop: {}
---
You solve the task.
`

test('1) 节点卡片、图预览与原生可聚焦控件都在', async () => {
  const editor = await mountEditor()
  try {
    await editor.render(parseModeDraft('think-gate', THINK_GATE))
    const cards = document.querySelectorAll('section[aria-label^="节点 "]')
    assert.equal(cards.length, 3)
    assert.equal(document.querySelectorAll('svg[role="img"]').length, 1)
    assert.match(document.body.textContent ?? '', /顺序：1\.gate\(gate\)/)
    // 编辑控件是原生 input/select/button，可被键盘聚焦。
    for (const tag of ['input', 'select', 'button', 'textarea']) {
      assert.ok(document.querySelector(tag) !== null, `应有 ${tag} 控件`)
    }
    assert.equal(document.querySelector('svg[role="img"]')?.getAttribute('aria-label'), '模式节点图')
  } finally {
    await editor.unmount()
  }
})

test('2) 添加节点、下移节点、切换 kind 回传正确草稿', async () => {
  const editor = await mountEditor()
  try {
    await editor.render(parseModeDraft('think-gate', THINK_GATE))
    const addThink = document.querySelector('button[aria-label="添加 think 节点"]')
    assert.ok(addThink !== null)
    await editor.click(addThink)
    assert.equal(editor.current().nodes.length, 4)
    assert.equal(editor.current().nodes.at(-1)?.kind, 'think')

    const moveDown = document.querySelector('button[aria-label^="下移节点 1"]')
    assert.ok(moveDown !== null)
    await editor.click(moveDown)
    assert.deepEqual(editor.current().nodes.map((node) => node.id), ['work', 'gate', 'done', 'step4'])

    const kindSelect = document.querySelector('select[aria-label="节点 1（work） 类型"]')
    assert.ok(kindSelect !== null)
    await editor.change(kindSelect, 'gate')
    assert.equal(editor.current().nodes[0]?.kind, 'gate')
    assert.deepEqual(editor.current().nodes[0]?.routes, [{ decision: '', target: '' }])
  } finally {
    await editor.unmount()
  }
})

test('3) 字段级错误与图问题文本可见', async () => {
  const editor = await mountEditor()
  try {
    let draft = parseModeDraft('bad', `---
skeleton:
  - id: a
    react: {}
  - id: a
    stop: {}
---
body
`)
    draft = addNode(draft, 'gate')
    draft = setNodeKind(draft, 2, 'gate')
    await editor.render(draft)
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    const text = alerts.join('\n')
    assert.match(text, /重复/)
    assert.match(text, /决策名不能为空/)
    assert.match(document.body.textContent ?? '', /校验问题/)
  } finally {
    await editor.unmount()
  }
})
