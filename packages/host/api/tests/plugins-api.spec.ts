/**
 * 插件管理 API 的契约测试：列表携带清单字段、install/remove 的 body 校验与
 * callback 调用；不测试插件代码执行（plugin 包自己的测试覆盖）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { createHarness } from '@new-harness/base'
import { createHarnessApi } from '../src/index.ts'

/**
 * 建一个最小 harness 与 API server。
 * @param options - 插件管理回调。
 * @returns 地址与关闭函数。
 */
async function boot(options: {
  list: () => readonly {
    name: string
    version?: string
    status?: string
    kind?: string
    description?: string
    dependencies?: Readonly<Record<string, string>>
  }[]
  install: (path: string) => Promise<unknown>
  installSpec?: (spec: string) => Promise<unknown>
  remove: (name: string) => Promise<unknown>
}) {
  const harness = await createHarness()
  const api = createHarnessApi({
    harness,
    listPlugins: options.list,
    installPlugin: options.install,
    installPluginSpec: options.installSpec,
    removePlugin: options.remove,
  })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.dispose()
    },
  }
}

test('1) GET /api/plugins 返回清单字段', async () => {
  const host = await boot({
    list: () => [{
      name: 'alpha',
      version: '1.2.3',
      status: 'loaded',
      kind: 'package',
      description: 'demo',
      dependencies: { beta: '^1.0.0' },
    }],
    install: async () => ({}),
    remove: async () => true,
  })
  try {
    const body = await (await fetch(`${host.url}/api/plugins`)).json() as {
      plugins: Array<Record<string, unknown>>
    }
    assert.equal(body.plugins.length, 1)
    assert.equal(body.plugins[0]?.name, 'alpha')
    assert.equal(body.plugins[0]?.kind, 'package')
    assert.deepEqual(body.plugins[0]?.dependencies, { beta: '^1.0.0' })
  } finally {
    await host.close()
  }
})

test('2) install/remove 校验 body 并调用回调', async () => {
  const calls: string[] = []
  const host = await boot({
    list: () => [],
    install: async (path) => {
      calls.push(`install:${path}`)
      return { name: 'alpha', status: 'loaded' }
    },
    installSpec: async (spec) => {
      calls.push(`spec:${spec}`)
      return { name: 'beta', status: 'loaded' }
    },
    remove: async (name) => {
      calls.push(`remove:${name}`)
      return true
    },
  })
  try {
    const invalidInstall = await fetch(`${host.url}/api/plugins/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '  ' }),
    })
    assert.equal(invalidInstall.status, 400)
    const installed = await fetch(`${host.url}/api/plugins/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'C:/tmp/alpha' }),
    })
    assert.equal(installed.status, 200)
    assert.deepEqual(await installed.json(), { plugin: { name: 'alpha', status: 'loaded' } })

    const specInstalled = await fetch(`${host.url}/api/plugins/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ spec: 'beta@1.2.0' }),
    })
    assert.equal(specInstalled.status, 200)
    assert.deepEqual(await specInstalled.json(), { plugin: { name: 'beta', status: 'loaded' } })

    const both = await fetch(`${host.url}/api/plugins/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'C:/tmp/alpha', spec: 'beta' }),
    })
    assert.equal(both.status, 400)

    const removed = await fetch(`${host.url}/api/plugins/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'alpha' }),
    })
    assert.equal(removed.status, 200)
    assert.deepEqual(await removed.json(), { removed: true })
    assert.deepEqual(calls, ['install:C:/tmp/alpha', 'spec:beta@1.2.0', 'remove:alpha'])
  } finally {
    await host.close()
  }
})
