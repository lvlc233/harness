/**
 * 插件页展示组件的契约（jsdom + 真实 React 根）：
 *
 * 1. 列表只显示后端报的字段：name/version/kind/status/error/description/依赖；
 * 2. 权限只作为“声明（安装契约，不是安全边界）”展示，后端没报时明说“未提供”，
 *    不补空数组伪装成“无权限”；
 * 3. 安装走 props 回调，空路径不回调；安装失败由 actionError 就地显示；
 * 4. 删除是两段确认，只有包目录可以删；
 * 5. 加载/空/读取失败都是真实状态。
 *
 * 不发真实请求：面板的数据层在容器里，由 `plugins-ui.spec.ts` 覆盖。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { PluginViewRow } from '../src/plugin-view.ts'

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
  install: string[]
  remove: string[]
  reload: string[]
  enabled: Array<{ name: string; enabled: boolean }>
  refresh: number
}

/** 一次渲染的观察面。 */
interface PanelFixture {
  /** 渲染。 */
  readonly render: (props: {
    readonly plugins: readonly PluginViewRow[]
    readonly loading?: boolean
    readonly listError?: string
    readonly actionError?: string
    readonly busyKey?: string
  }) => Promise<void>
  /** 动作记录。 */
  readonly actions: Actions
  /** 点一下元素。 */
  readonly click: (element: Element) => Promise<void>
  /** 改输入框并触发 React 的 change。 */
  readonly change: (element: Element, value: string) => Promise<void>
  /** 清理。 */
  readonly unmount: () => Promise<void>
}

/**
 * 在 jsdom 上挂一个 ExtensionsPanel。
 * @returns 夹具。
 */
async function mountPanel(): Promise<PanelFixture> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:61093/' })
  const restoreGlobals = installGlobals(dom)
  const react = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { ExtensionsPanel } = await import('../src/ExtensionsPanel.tsx')
  // tsx 用 classic JSX 转换，组件在运行时读全局 React；与 apps/client 其它 jsdom
  // 测试一样，渲染前把 react 挂到 globalThis，卸载时还原。
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: react, configurable: true, writable: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const { act, createElement } = react
  const actions: Actions = { install: [], remove: [], reload: [], enabled: [], refresh: 0 }
  const render: PanelFixture['render'] = async (props) => {
    await act(async () => {
      root.render(createElement(ExtensionsPanel, {
        plugins: props.plugins,
        loading: props.loading ?? false,
        ...(props.listError === undefined ? {} : { listError: props.listError }),
        ...(props.actionError === undefined ? {} : { actionError: props.actionError }),
        ...(props.busyKey === undefined ? {} : { busyKey: props.busyKey }),
        onRefresh: () => {
          actions.refresh += 1
        },
        onReload: (name: string) => actions.reload.push(name),
        onSetEnabled: (name: string, enabled: boolean) => actions.enabled.push({ name, enabled }),
        onRemove: (name: string) => actions.remove.push(name),
        onInstall: (path: string) => actions.install.push(path),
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
 * 按 aria-label 取元素。
 * @param label - 标签。
 * @returns 元素。
 */
function elementByLabel(label: string): HTMLElement {
  const element = document.querySelector(`[aria-label="${label}"]`)
  assert.ok(element instanceof HTMLElement, `缺少元素 ${label}`)
  return element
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

/** 一个已加载的包插件。 */
function packagePlugin(overrides: Partial<PluginViewRow> = {}): PluginViewRow {
  return {
    name: 'alpha',
    version: '1.2.0',
    status: 'loaded',
    kind: 'package',
    description: '示例插件',
    dependencies: { beta: '^1.0.0' },
    permissions: { tools: ['alpha_lookup'] },
    ...overrides,
  }
}

test('1) 列表展示真实字段与权限声明；legacy 不显示删除', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({ plugins: [packagePlugin(), { name: 'old', kind: 'legacy', status: 'disabled' }] })
    const text = document.body.textContent ?? ''
    assert.match(text, /alpha/)
    assert.match(text, /v1\.2\.0/)
    assert.match(text, /已加载/)
    assert.match(text, /依赖：beta@\^1\.0\.0/)
    assert.match(text, /权限声明（安装契约，不是安全边界）/)
    assert.match(text, /alpha_lookup/)
    // legacy 来源与权限说明：没有清单就不假装有声明。
    assert.match(text, /旧裸文件/)
    assert.match(text, /旧裸文件没有清单，也没有工具权限声明/)
    assert.match(text, /已禁用/)
    // 只有包目录能删除；alpha 有删除按钮，old 没有。
    assert.ok(document.querySelector('[aria-label="删除插件 alpha"]') !== null)
    assert.equal(document.querySelector('[aria-label="删除插件 old"]'), null)
    // 禁用行显示「启用」，已加载行显示「禁用」。
    assert.equal(button('禁用').disabled, false)
    assert.equal(button('启用').disabled, false)
  } finally {
    await panel.unmount()
  }
})

test('2) 失败/阻塞状态与错误原文可见；权限缺失时明说后端未提供', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({
      plugins: [
        packagePlugin({ name: 'broken', status: 'failed', error: 'plugin "broken" tool permissions mismatch' }),
        packagePlugin({ name: 'blocked', status: 'blocked', error: 'blocked by dependency "alpha"', permissions: undefined }),
      ],
    })
    const text = document.body.textContent ?? ''
    assert.match(text, /加载失败/)
    assert.match(text, /tool permissions mismatch/)
    assert.match(text, /依赖阻塞/)
    assert.match(text, /blocked by dependency "alpha"/)
    assert.match(text, /权限声明：后端未提供/)
  } finally {
    await panel.unmount()
  }
})

test('3) 安装：空路径不回调；有路径按原样回调；失败错误就地显示', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({ plugins: [] })
    await panel.click(button('安装'))
    assert.deepEqual(panel.actions.install, [])
    assert.match(document.body.textContent ?? '', /请填写本地插件目录/)

    await panel.change(elementByLabel('本地插件目录'), '  G:\\plugins\\hello  ')
    await panel.click(button('安装'))
    assert.deepEqual(panel.actions.install, ['G:\\plugins\\hello'])

    await panel.render({ plugins: [], actionError: 'plugin.json: "permissions" must be an object' })
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    assert.match(alerts.join('\n'), /插件操作失败：plugin\.json/)
    assert.equal((document.body.textContent ?? '').includes('插件已安装'), false)
  } finally {
    await panel.unmount()
  }
})

test('4) 删除是两段确认；取消不删除', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({ plugins: [packagePlugin()] })
    await panel.click(elementByLabel('删除插件 alpha'))
    assert.deepEqual(panel.actions.remove, [])
    await panel.click(button('取消'))
    assert.deepEqual(panel.actions.remove, [])
    assert.equal(document.querySelector('[aria-label="删除插件 alpha"]') !== null, true)

    await panel.click(elementByLabel('删除插件 alpha'))
    await panel.click(button('确认删除'))
    assert.deepEqual(panel.actions.remove, ['alpha'])
  } finally {
    await panel.unmount()
  }
})

test('5) 启用/禁用与重载回调带真实参数；busy 时动作禁用', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({ plugins: [packagePlugin()] })
    await panel.click(button('禁用'))
    await panel.click(button('重载'))
    assert.deepEqual(panel.actions.enabled, [{ name: 'alpha', enabled: false }])
    assert.deepEqual(panel.actions.reload, ['alpha'])

    await panel.render({ plugins: [packagePlugin({ status: 'disabled' })] })
    await panel.click(button('启用'))
    assert.deepEqual(panel.actions.enabled.at(-1), { name: 'alpha', enabled: true })

    await panel.render({ plugins: [packagePlugin()], busyKey: 'remove:alpha' })
    assert.equal(button('禁用').disabled, true)
    assert.equal(button('重载').disabled, true)
  } finally {
    await panel.unmount()
  }
})

test('6) 加载、空列表与读取失败是真实状态', async () => {
  const panel = await mountPanel()
  try {
    await panel.render({ plugins: [], loading: true })
    assert.match(document.body.textContent ?? '', /正在读取插件…/)

    await panel.render({ plugins: [], loading: false })
    assert.match(document.body.textContent ?? '', /没有发现插件/)

    await panel.render({ plugins: [], listError: '无法连接本地 Harness 服务' })
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? '')
    assert.match(alerts.join('\n'), /插件列表读取失败：无法连接本地 Harness 服务/)
    await panel.click(button('重试'))
    assert.equal(panel.actions.refresh, 1)
  } finally {
    await panel.unmount()
  }
})
