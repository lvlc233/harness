/**
 * 浏览器工具的契约测试：两个工具的声明、打开页面的投影与截断、截图结果、
 * 非 http(s) 拒绝，以及缺 provider 时挂载即失败。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import BrowserService from '@new-harness/browser'
import type { BrowserOpenOptions, BrowserPage, BrowserScreenshotOptions } from '@new-harness/browser'
import { LocalFsProvider } from '@new-harness/fs-local'
import ToolRegistry from '@new-harness/tools'
import { mountBrowserTools } from '../src/index.ts'

/** 打开页面时记录到的调用。 */
interface Recorded {
  readonly url: string
  readonly options: BrowserOpenOptions
  readonly shot?: BrowserScreenshotOptions
}

/**
 * 挂一个带 stub provider 的 context 并挂工具。
 * @param page - stub 返回的页面。
 * @param options - 工具选项、是否给 provider 截图能力、根目录与是否挂 fs。
 * @returns context、执行器、调用记录与根目录。
 */
async function boot(
  page: Partial<BrowserPage> = {},
  options: { screenshot?: boolean; maxChars?: number; root?: string; mountFs?: boolean } = {},
) {
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  await ctx.use(BrowserService)
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'harness-browser-root-'))
  if (options.mountFs === true) new LocalFsProvider(ctx, { root })
  const recorded: Recorded[] = []
  ctx.browser.registerProvider({
    name: 'stub',
    async fetchPage(url, openOptions = {}) {
      recorded.push({ url, options: openOptions })
      return {
        url,
        finalUrl: page.finalUrl ?? url,
        ...(page.title === undefined ? {} : { title: page.title }),
        text: page.text ?? 'text',
      }
    },
    ...(options.screenshot === true
      ? {
        async screenshot(url: string, shotOptions: BrowserScreenshotOptions = {}) {
          recorded.push({ url, options: {}, shot: shotOptions })
          return { path: shotOptions.path ?? '/tmp/default.png', width: 1280, height: 800 }
        },
      }
      : {}),
  })
  mountBrowserTools(ctx, {
    ...(options.maxChars === undefined ? {} : { maxChars: options.maxChars }),
    ...(options.mountFs === true ? {} : { root }),
  })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, run, recorded, root }
}

test('1) 挂载后声明 browser_open 与 browser_screenshot', async () => {
  const { ctx } = await boot()
  assert.deepEqual(ctx.tools.schemas().map((schema) => schema.name).sort(), ['browser_open', 'browser_screenshot'])
  await ctx.fiber.dispose()
})

test('2) browser_open 返回标题、最终地址与正文', async () => {
  const { ctx, run } = await boot({ title: 'Example', finalUrl: 'https://example.com/final', text: 'hello world' })
  const result = await run('browser_open', { url: 'https://example.com/start' })
  assert.equal(result.isError, false)
  assert.equal(result.content, 'Example\nhttps://example.com/final\n\nhello world')
  await ctx.fiber.dispose()
})

test('3) 没有标题或正文时给出确定性占位', async () => {
  const { ctx, run } = await boot({ text: '' })
  const result = await run('browser_open', { url: 'https://example.com/' })
  assert.equal(result.content, '(no title)\nhttps://example.com/\n\n(no visible text)')
  await ctx.fiber.dispose()
})

test('4) 正文按 maxChars 截断并标记', async () => {
  const { ctx, run } = await boot({ text: 'abcdefghij' }, { maxChars: 4 })
  const result = await run('browser_open', { url: 'https://example.com/' })
  assert.equal(result.content, '(no title)\nhttps://example.com/\n\nabcd\n[truncated]')
  await ctx.fiber.dispose()
})

test('5) 非 http(s) URL 是错误结果', async () => {
  const { ctx, run } = await boot()
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)']) {
    const result = await run('browser_open', { url })
    assert.equal(result.isError, true)
    assert.match(result.content, /unsupported protocol/)
  }
  const missing = await run('browser_open', {})
  assert.equal(missing.isError, true)
  assert.match(missing.content, /"url" must be a non-empty string/)
  await ctx.fiber.dispose()
})

test('6) 工作区内的截图路径按根解析后交给 provider', async () => {
  const { ctx, run, recorded, root } = await boot({}, { screenshot: true })
  const result = await run('browser_screenshot', { url: 'https://example.com/', path: 'shots/a.png' })
  const expected = join(root, 'shots', 'a.png')
  assert.equal(result.isError, false)
  assert.equal(result.content, `screenshot saved to ${expected} (1280x800)`)
  assert.equal(recorded[0]!.shot?.path, expected)
  await ctx.fiber.dispose()
})

test('7) provider 没有截图能力时返回明确错误', async () => {
  const { ctx, run } = await boot({})
  const result = await run('browser_screenshot', { url: 'https://example.com/' })
  assert.equal(result.isError, true)
  assert.match(result.content, /browser provider "stub" does not support screenshots/)
  await ctx.fiber.dispose()
})

test('8) 没有 browser service 时挂载直接失败', async () => {
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  assert.throws(
    () => mountBrowserTools(ctx),
    /mountBrowserTools requires a browser provider; mount @new-harness\/browser \+ @new-harness\/browser-local or pass options\.browser/,
  )
  await ctx.fiber.dispose()
})

test('9) 越界截图路径被拒且不调用 provider', async () => {
  const { ctx, run, recorded } = await boot({}, { screenshot: true })
  for (const path of ['../escaped.png', '../../escaped.png', join('..', '..', 'escaped.png')]) {
    const result = await run('browser_screenshot', { url: 'https://example.com/', path })
    assert.equal(result.isError, true)
    assert.match(result.content, /escapes the filesystem root/)
  }
  assert.equal(recorded.length, 0)
  await ctx.fiber.dispose()
})

test('10) 不传 root 时用 ctx.fs 的根约束截图路径', async () => {
  const { ctx, run, recorded, root } = await boot({}, { screenshot: true, mountFs: true })
  const inside = await run('browser_screenshot', { url: 'https://example.com/', path: 'inside.png' })
  assert.equal(inside.isError, false)
  assert.equal(recorded[0]!.shot?.path, join(root, 'inside.png'))
  const escaped = await run('browser_screenshot', { url: 'https://example.com/', path: '../escape.png' })
  assert.equal(escaped.isError, true)
  assert.match(escaped.content, /escapes the filesystem root/)
  await ctx.fiber.dispose()
})
