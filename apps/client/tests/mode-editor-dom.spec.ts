/**
 * 模式契约编辑器的组件契约（jsdom + 真实 React 根）：
 *
 * 八种能力类型都有需求选择；组织方式可切到顺序并编辑阶段；内置只读；问题列表可见；
 * 页面没有节点/边/图这类旧拓扑语义。样式与像素外观由页面验收覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { ReactElement } from 'react'
import { blankModeDraft, draftFromContract, setOrganizationKind } from '@new-harness/client-ui-core/mode-draft'
import type { ModeDraft } from '@new-harness/client-ui-core/mode-draft'
import type { ModeIssue } from '@new-harness/client-ui-core/types'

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
  /** 最近一次 onChange 收到的草稿。 */
  readonly current: () => ModeDraft
  /** 当前容器。 */
  readonly container: HTMLElement
  /** 改一个原生控件的值并触发 change，然后重渲染受控草稿。 */
  readonly change: (selector: string, value: string) => Promise<void>
  /** 点一个元素。 */
  readonly click: (element: Element) => Promise<void>
  /** 卸载并还原全局。 */
  readonly unmount: () => Promise<void>
}

/**
 * 在 jsdom 上挂一个受控的 ModeEditor。
 * @param initial - 初始草稿。
 * @param options - 只读与问题列表。
 * @returns 夹具。
 */
async function mountEditor(
  initial: ModeDraft,
  options: { disabled?: boolean; idEditable?: boolean; issues?: readonly ModeIssue[] } = {},
): Promise<EditorFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61094/' })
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
  let current = initial
  const currentDraft = (): ModeDraft => current

  const render = async (draft: ModeDraft, issues: readonly ModeIssue[] = options.issues ?? []): Promise<void> => {
    current = draft
    await act(async () => {
      root.render(createElement(ModeEditor, {
        draft,
        issues,
        ...(options.disabled === undefined ? {} : { disabled: options.disabled }),
        ...(options.idEditable === undefined ? {} : { idEditable: options.idEditable }),
        onChange: (next: ModeDraft) => {
          current = next
        },
      }) as ReactElement)
    })
  }
  await render(initial)
  return {
    current: () => current,
    container,
    async change(selector, value) {
      const element = container.querySelector(selector)
      assert.ok(element, `找不到控件 ${selector}`)
      const view = dom.window as unknown as { HTMLSelectElement: typeof HTMLSelectElement; Event: typeof Event }
      const isSelect = element instanceof view.HTMLSelectElement
      const prototype = isSelect ? view.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype
      const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value')
      assert.ok(descriptor?.set, '控件没有原生 value setter')
      await act(async () => {
        descriptor.set?.call(element, value)
        element.dispatchEvent(new view.Event('input', { bubbles: true }))
        element.dispatchEvent(new view.Event('change', { bubbles: true }))
      })
      await render(currentDraft())
    },
    async click(element) {
      await act(async () => {
        ;(element as HTMLElement).click()
      })
      await render(currentDraft())
    },
    async unmount() {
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

test('1) 八种能力类型都有需求选择，改一项回传新草稿', async () => {
  const view = await mountEditor(blankModeDraft('custom'))
  try {
    const selects = view.container.querySelectorAll('select[aria-label$="能力需求"]')
    assert.equal(selects.length, 8)
    const labels = Array.from(selects).map((select) => select.getAttribute('aria-label'))
    assert.ok(labels.includes('模型能力需求'))
    assert.ok(labels.includes('工具能力需求'))
    assert.ok(labels.includes('附件能力需求'))

    await view.change('select[aria-label="工具能力需求"]', 'required')
    assert.equal(view.current().capabilities.tools, 'required')
  } finally {
    await view.unmount()
  }
})

test('2) 组织方式切到顺序后出现阶段编辑；增删阶段回传草稿', async () => {
  const view = await mountEditor(blankModeDraft('custom'))
  try {
    assert.equal(view.container.querySelectorAll('input[aria-label^="阶段"]').length, 0)
    await view.change('select[aria-label="组织方式"]', 'sequence')
    const draft = view.current()
    assert.equal(draft.organization.kind, 'sequence')
    assert.deepEqual(draft.organization.phases.map((phase) => phase.id), ['plan', 'execute'])
    assert.equal(view.container.querySelectorAll('input[aria-label^="阶段"]').length, 2)

    await view.change('select[aria-label="阶段 2 组织方式"]', 'single')
    assert.equal(view.current().organization.phases[1]?.organization, 'single')

    const add = Array.from(view.container.querySelectorAll('button')).find((button) => button.textContent?.includes('添加阶段'))
    assert.ok(add)
    await view.click(add)
    assert.equal(view.current().organization.phases.length, 3)

    await view.change('input[aria-label="阶段 3 id"]', 'summarize')
    assert.equal(view.current().organization.phases[2]?.id, 'summarize')
  } finally {
    await view.unmount()
  }
})

test('3) 问题列表可见；内置只读时所有控件 disabled', async () => {
  const draft = setOrganizationKind(blankModeDraft('custom'), 'tool-loop')
  const view = await mountEditor(draft, {
    disabled: true,
    issues: [{ field: 'capabilities.tools', message: '组织方式要求声明 tools 能力' }],
  })
  try {
    const alert = view.container.querySelector('[role="alert"][aria-label="模式校验问题"]')
    assert.ok(alert)
    assert.match(alert.textContent ?? '', /capabilities\.tools/)
    assert.equal(view.container.querySelector('select[aria-label="组织方式"]')?.hasAttribute('disabled'), true)
    assert.equal(view.container.querySelector('textarea[aria-label="模式提示词"]')?.hasAttribute('disabled'), true)
    assert.match(view.container.textContent ?? '', /工具循环/)
    assert.doesNotMatch(view.container.textContent ?? '', /节点|骨架|图预览/)
  } finally {
    await view.unmount()
  }
})

test('4) 自定义模式的 id 可编辑；已有模式 id 锁定并给提示', async () => {
  const detail = {
    id: 'review',
    description: 'review',
    capabilities: { model: { required: true } },
    organization: { kind: 'single' as const },
  }
  const view = await mountEditor(draftFromContract(detail), { idEditable: true })
  try {
    const idInput = view.container.querySelector('input[aria-label="模式 id"]')
    assert.equal(idInput?.hasAttribute('disabled'), false)
    await view.change('input[aria-label="模式 id"]', 'review-2')
    assert.equal(view.current().id, 'review-2')
  } finally {
    await view.unmount()
  }

  const locked = await mountEditor(draftFromContract(detail))
  try {
    assert.equal(locked.container.querySelector('input[aria-label="模式 id"]')?.hasAttribute('disabled'), true)
    assert.match(locked.container.textContent ?? '', /另存副本/)
  } finally {
    await locked.unmount()
  }
})
