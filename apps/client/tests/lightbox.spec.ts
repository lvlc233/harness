/**
 * 图片灯箱的 DOM 契约测试：用 jsdom 挂真实 React 根，验证缩略图点击打开
 * portal 灯箱、Esc 与点背景关闭，以及关闭后 DOM 里不再有灯箱。
 *
 * 只覆盖 `AttachmentThumb` 的交互与 DOM 形状；样式与像素外观由页面验收覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { Attachment } from '@new-harness/client-ui-core/types'

/** 一张已上传图片的附件；sha256 是 64 位小写十六进制。 */
const IMAGE: Attachment = {
  id: 'a'.repeat(64),
  name: 'pixel.png',
  kind: 'image',
  ref: {
    id: 'a'.repeat(64),
    mediaType: 'image/png',
    size: 3,
    sha256: 'a'.repeat(64),
  },
}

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
  'HTMLImageElement',
  'MutationObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const

/**
 * 把 jsdom 的 window 装成全局环境，并返回还原函数。
 *
 * `harness-runtime` 在模块加载时读 `location.search`，所以必须在 import 它之前
 * 装好全局；还原时恢复原有属性描述符，避免影响同进程里的其它测试。
 * @param dom - 本次测试使用的 JSDOM 实例。
 * @returns 还原全局环境的函数。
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
  previous.set(
    'IS_REACT_ACT_ENVIRONMENT',
    Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT'),
  )
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
    writable: true,
  })
  return () => {
    for (const [key, descriptor] of previous) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[key]
      else Object.defineProperty(globalThis, key, descriptor)
    }
  }
}

/**
 * 在一个新的 jsdom + React 根上渲染可缩放缩略图。
 * @returns 根、容器、act 与清理函数。
 */
async function mountThumb(): Promise<{
  container: HTMLElement
  act: (callback: () => Promise<void> | void) => Promise<void>
  unmount: () => Promise<void>
  restore: () => void
}> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://127.0.0.1:61093/',
  })
  const restoreGlobals = installGlobals(dom)
  const originalFetch = globalThis.fetch
  // 缩略图先取字节再转 blob URL：桩掉 fetch，避免真实网络。
  globalThis.fetch = (async () =>
    new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })) as typeof fetch

  const [{ createRoot }, react, { AttachmentThumb }] = await Promise.all([
    import('react-dom/client'),
    import('react'),
    import('@new-harness/client-ui-chat'),
  ])
  const { act, createElement } = react
  // 测试直接加载包的 .tsx 源码：tsx/esbuild 没有 apps/client 的 jsx 配置，按
  // 经典运行时输出 React.createElement，所以这里补一个全局 React。
  const restoreReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', {
    value: react,
    configurable: true,
    writable: true,
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(AttachmentThumb, { attachment: IMAGE, zoomable: true }))
  })
  // 等缩略图的取字节 Promise 落定并触发一次渲染。
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return {
    container,
    act,
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
      globalThis.fetch = originalFetch
      if (restoreReact === undefined) delete (globalThis as Record<string, unknown>).React
      else Object.defineProperty(globalThis, 'React', restoreReact)
      dom.window.close()
      restoreGlobals()
    },
    restore: () => {
      globalThis.fetch = originalFetch
      restoreGlobals()
    },
  }
}

test('1) 点击缩略图打开 portal 灯箱；关闭后 DOM 里没有灯箱', async () => {
  const view = await mountThumb()
  try {
    // 无图时不渲染任何灯箱层，缩略图本身是按钮。
    assert.equal(document.querySelector('.image-lightbox'), null)
    const thumb = view.container.querySelector('button.attachment-zoom')
    assert.ok(thumb instanceof HTMLElement, '缩略图应渲染成可点击按钮')
    assert.ok(thumb.querySelector('img'), '按钮里应显示缩略图图片')

    await view.act(async () => {
      thumb.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const lightbox = document.querySelector('.image-lightbox')
    assert.ok(lightbox instanceof HTMLElement, '点击后应出现灯箱')
    // portal 挂在 body 下，而不是缩略图容器里。
    assert.equal(lightbox.parentElement, document.body)
    assert.equal(view.container.querySelector('.image-lightbox'), null)
    const image = lightbox.querySelector('img.image-lightbox-img')
    assert.ok(image instanceof HTMLImageElement)
    assert.match(image.getAttribute('src') ?? '', /^blob:/)
    assert.equal(image.getAttribute('alt'), 'pixel.png')
    assert.equal(document.querySelectorAll('.image-lightbox').length, 1)
  } finally {
    await view.unmount()
  }
})

test('2) Esc 关闭灯箱，且不再留下遮罩', async () => {
  const view = await mountThumb()
  try {
    const thumb = view.container.querySelector('button.attachment-zoom')
    assert.ok(thumb instanceof HTMLElement)
    await view.act(async () => {
      thumb.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    assert.ok(document.querySelector('.image-lightbox'))

    await view.act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(document.querySelector('.image-lightbox'), null)
  } finally {
    await view.unmount()
  }
})

test('3) 点击背景关闭灯箱；点击原图本身不关闭', async () => {
  const view = await mountThumb()
  try {
    const thumb = view.container.querySelector('button.attachment-zoom')
    assert.ok(thumb instanceof HTMLElement)
    await view.act(async () => {
      thumb.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const lightbox = document.querySelector('.image-lightbox')
    const image = document.querySelector('.image-lightbox-img')
    assert.ok(lightbox instanceof HTMLElement && image instanceof HTMLElement)

    // 点原图：target 不是遮罩本身，不关闭。
    await view.act(async () => {
      image.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    assert.ok(document.querySelector('.image-lightbox'), '点原图不应关闭')

    await view.act(async () => {
      lightbox.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    assert.equal(document.querySelector('.image-lightbox'), null)
  } finally {
    await view.unmount()
  }
})
