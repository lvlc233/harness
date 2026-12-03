/**
 * 浏览器 seam 的契约测试：provider 注册与路由、缺 provider/缺能力的稳定错误、
 * 注销，以及只放行 http/https 的 URL 校验。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import BrowserService, { BrowserError, parseHttpUrl } from '../src/index.ts'
import type { BrowserPage, BrowserProvider } from '../src/index.ts'

/**
 * 造一个最小 provider；`screenshot` 仅在 `withScreenshot` 时实现。
 * @param name - provider 名。
 * @param withScreenshot - 是否带截图能力。
 * @returns provider 与调用记录。
 */
function stub(name: string, withScreenshot = false) {
  const calls: string[] = []
  const page: BrowserPage = { url: 'https://example.com/', finalUrl: 'https://example.com/', title: 'Example', text: 'hello' }
  const provider: BrowserProvider = {
    name,
    async fetchPage(url) {
      calls.push(url)
      return { ...page, url, finalUrl: url }
    },
    ...(withScreenshot
      ? {
        async screenshot(url: string) {
          calls.push(`shot:${url}`)
          return { path: '/tmp/shot.png', width: 1280, height: 800 }
        },
      }
      : {}),
  }
  return { provider, calls }
}

/**
 * 挂载 seam 与一个带截图能力、名字为 `primary` 的 provider。
 * @returns context 与调用记录。
 */
async function boot() {
  const ctx = new Context()
  await ctx.use(BrowserService)
  const first = stub('primary', true)
  ctx.browser.registerProvider(first.provider)
  return { ctx, calls: first.calls }
}

async function assertCode(action: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof BrowserError)
    assert.equal(error.code, code)
    return true
  })
}

test('1) 没有 provider 时打开/截图都报 BROWSER_NO_PROVIDER 并提示挂哪个包', async () => {
  const ctx = new Context()
  await ctx.use(BrowserService)
  await assertCode(() => ctx.browser.fetchPage('https://example.com/'), 'BROWSER_NO_PROVIDER')
  await assert.rejects(
    () => ctx.browser.fetchPage('https://example.com/'),
    /no browser provider is registered; mount @new-harness\/browser-local to fetch pages/,
  )
  await assertCode(() => ctx.browser.screenshot('https://example.com/'), 'BROWSER_NO_PROVIDER')
  await ctx.fiber.dispose()
})

test('2) 缺省路由到第一个 provider，显式名字路由到对应 provider', async () => {
  const { ctx, calls } = await boot()
  const page = await ctx.browser.fetchPage('https://example.com/a')
  assert.deepEqual(page, {
    url: 'https://example.com/a',
    finalUrl: 'https://example.com/a',
    title: 'Example',
    text: 'hello',
  })
  assert.equal(calls[0], 'https://example.com/a')

  const second = stub('secondary')
  ctx.browser.registerProvider(second.provider)
  await ctx.browser.fetchPage('https://example.com/b', { provider: 'secondary' })
  assert.deepEqual(second.calls, ['https://example.com/b'])
  assert.deepEqual(ctx.browser.listProviders(), ['primary', 'secondary'])

  await assertCode(
    () => ctx.browser.fetchPage('https://example.com/', { provider: 'missing' }),
    'BROWSER_NO_PROVIDER',
  )
  await assert.rejects(
    () => ctx.browser.fetchPage('https://example.com/', { provider: 'missing' }),
    /no browser provider named "missing" can fetch pages/,
  )
  await ctx.fiber.dispose()
})

test('3) 没有截图能力时抛 BROWSER_UNSUPPORTED，而不是静默降级', async () => {
  const ctx = new Context()
  await ctx.use(BrowserService)
  const plain = stub('plain')
  ctx.browser.registerProvider(plain.provider)
  assert.equal('screenshot' in plain.provider, false)
  await assertCode(() => ctx.browser.screenshot('https://example.com/'), 'BROWSER_UNSUPPORTED')
  await assert.rejects(
    () => ctx.browser.screenshot('https://example.com/'),
    /browser provider "plain" does not support screenshots/,
  )
  await ctx.fiber.dispose()
})

test('4) 截图把输出路径与视口透传给 provider', async () => {
  const { ctx } = await boot()
  const shot = await ctx.browser.screenshot('https://example.com/', { path: '/tmp/x.png', width: 800, height: 600 })
  assert.deepEqual(shot, { path: '/tmp/shot.png', width: 1280, height: 800 })
  await ctx.fiber.dispose()
})

test('5) 同名或空名 provider 被拒绝', async () => {
  const { ctx } = await boot()
  const duplicate = stub('primary')
  assert.throws(
    () => ctx.browser.registerProvider(duplicate.provider),
    /browser provider "primary" is already registered/,
  )
  assert.throws(() => ctx.browser.registerProvider(stub('').provider), /non-empty name/)
  await ctx.fiber.dispose()
})

test('6) 注销 disposer 后回到无 provider 状态', async () => {
  const ctx = new Context()
  await ctx.use(BrowserService)
  const entry = stub('temp')
  const dispose = ctx.browser.registerProvider(entry.provider)
  assert.deepEqual(ctx.browser.listProviders(), ['temp'])
  dispose()
  // 重复调用 disposer 不报错，也不影响后来注册的同名 provider。
  dispose()
  assert.deepEqual(ctx.browser.listProviders(), [])
  await assertCode(() => ctx.browser.fetchPage('https://example.com/'), 'BROWSER_NO_PROVIDER')
  const again = stub('temp')
  ctx.browser.registerProvider(again.provider)
  assert.deepEqual(ctx.browser.listProviders(), ['temp'])
  await ctx.fiber.dispose()
})

test('7) URL 只放行 http/https，非法地址在选中 provider 之前就失败', async () => {
  const { ctx, calls } = await boot()
  for (const raw of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.com/x', 'not a url']) {
    await assertCode(() => ctx.browser.fetchPage(raw), 'BROWSER_INVALID_URL')
  }
  assert.deepEqual(calls, [])
  await assert.rejects(
    () => ctx.browser.fetchPage('file:///etc/passwd'),
    /unsupported protocol "file:"/,
  )
  assert.equal(parseHttpUrl('https://example.com/a?b=1').href, 'https://example.com/a?b=1')
  assert.equal(parseHttpUrl('http://127.0.0.1:8080/').protocol, 'http:')
  await ctx.fiber.dispose()
})
