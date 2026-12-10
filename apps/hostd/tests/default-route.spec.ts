/**
 * 部署默认模型（`llm.json` 顶层 `default`）在真实宿主上的契约。
 *
 * 覆盖三件事：入口没有显式 route 时冷启动按 `default` 解析 route；`PUT /api/llm`
 * 改 `default` 后立即生效并能 GET 往返；坏 `default` 只进 warning、不阻止启动。
 * 用例清空内置 provider 的 key 环境变量，保证目录发现只在本机失败，不联网。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startHostd } from '../src/hostd.ts'
import type { Hostd } from '../src/hostd.ts'

/**
 * 在 run 期间清空内置 provider 的 key 环境变量，让目录发现不离开本机。
 * @param run - 要跑的用例。
 * @returns 用例返回值。
 */
async function withoutProviderKeys<T>(run: () => Promise<T>): Promise<T> {
  const names = ['DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']
  const saved = names.map((name) => [name, process.env[name]] as const)
  try {
    for (const name of names) delete process.env[name]
    return await run()
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

/**
 * 发一个 JSON 请求。
 * @param base - 根地址。
 * @param path - 路径。
 * @param init - 方法/请求体。
 * @returns 状态码、JSON 体与原始文本。
 */
async function call(
  base: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; text: string }> {
  const response = await fetch(base + path, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    ...(init.body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  let body: any
  try { body = text === '' ? undefined : JSON.parse(text) } catch { body = text }
  return { status: response.status, body, text }
}

/**
 * 起一个宿主；用例结束时删掉临时目录。
 * @param home - 已准备好的 harness home。
 * @returns 宿主、home 与关闭函数。
 */
async function boot(home: string): Promise<Hostd> {
  const cwd = await mkdtemp(join(tmpdir(), 'hostd-default-route-cwd-'))
  return await startHostd({ port: 0, home, cwd })
}

/**
 * 建一个带 `llm.json` 的临时 home。
 * @param config - 写入 `llm.json` 的对象；undefined 表示不建文件。
 * @returns home 路径。
 */
async function makeHome(config?: unknown): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'hostd-default-route-home-'))
  if (config !== undefined) await writeFile(join(home, 'llm.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  return home
}

/**
 * 读 home 下的 llm.json。
 * @param home - harness home。
 * @returns 解析结果。
 */
async function readLlm(home: string): Promise<any> {
  return JSON.parse(await readFile(join(home, 'llm.json'), 'utf8'))
}

test('1) 有 default：冷启动 route 就是 llm.json 的 default', async () => {
  await withoutProviderKeys(async () => {
    const home = await makeHome({
      schemaVersion: 1,
      default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
    })
    const host = await boot(home)
    try {
      const status = await call(host.url, '/api/status')
      assert.equal(status.status, 200)
      assert.equal(status.body.provider, 'deepseek')
      assert.equal(status.body.model, 'deepseek-v4.1-flash')

      const llm = await call(host.url, '/api/llm')
      assert.equal(llm.status, 200)
      assert.deepEqual(llm.body.default, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    } finally {
      await host.close()
      await rm(home, { recursive: true, force: true })
    }
  })
})

test('2) 没有 default：route 保持内置 deepseek / deepseek-chat，GET 不返回 default', async () => {
  await withoutProviderKeys(async () => {
    const home = await makeHome({ schemaVersion: 1, providers: { deepseek: { temperature: 0.2 } } })
    const host = await boot(home)
    try {
      const status = await call(host.url, '/api/status')
      assert.equal(status.body.provider, 'deepseek')
      assert.equal(status.body.model, 'deepseek-chat')

      const llm = await call(host.url, '/api/llm')
      assert.equal(llm.body.default, undefined)
    } finally {
      await host.close()
      await rm(home, { recursive: true, force: true })
    }
  })
})

test('3) PUT default → 立即生效、GET 往返、落盘；null 清除', async () => {
  await withoutProviderKeys(async () => {
    const home = await makeHome()
    const host = await boot(home)
    try {
      const saved = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' } },
      })
      assert.equal(saved.status, 200)
      assert.deepEqual(saved.body.default, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
      assert.deepEqual((await readLlm(home)).default, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })

      // 不重开会话也立即切过去，下一条消息就用新模型。
      const status = await call(host.url, '/api/status')
      assert.equal(status.body.model, 'deepseek-v4.1-flash')

      const roundTrip = await call(host.url, '/api/llm')
      assert.deepEqual(roundTrip.body.default, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })

      const cleared = await call(host.url, '/api/llm', { method: 'PUT', body: { default: null } })
      assert.equal(cleared.status, 200)
      assert.equal(cleared.body.default, undefined)
      assert.equal((await readLlm(home)).default, undefined)
      assert.equal((await call(host.url, '/api/llm')).body.default, undefined)
    } finally {
      await host.close()
      await rm(home, { recursive: true, force: true })
    }
  })
})

test('4) PUT default 指向未挂载 provider：400、文件不变、route 不变', async () => {
  await withoutProviderKeys(async () => {
    const config = { schemaVersion: 1, providers: { deepseek: { temperature: 0.2 } } }
    const home = await makeHome(config)
    const before = await readFile(join(home, 'llm.json'), 'utf8')
    const host = await boot(home)
    try {
      const rejected = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { default: { provider: 'local-proxy', model: 'x' } },
      })
      assert.equal(rejected.status, 400)
      assert.equal(rejected.body.error, 'unknown llm provider "local-proxy"')
      assert.equal(await readFile(join(home, 'llm.json'), 'utf8'), before)
      assert.equal((await call(host.url, '/api/status')).body.model, 'deepseek-chat')
    } finally {
      await host.close()
      await rm(home, { recursive: true, force: true })
    }
  })
})

test('5) 坏 default（未知 provider）启动只留 warning，route 回落到 deepseek-chat', async () => {
  await withoutProviderKeys(async () => {
    const home = await makeHome({
      schemaVersion: 1,
      default: { provider: 'local-proxy', model: 'x' },
    })
    const host = await boot(home)
    try {
      const status = await call(host.url, '/api/status')
      assert.equal(status.status, 200)
      assert.equal(status.body.model, 'deepseek-chat')

      const models = await call(host.url, '/api/models')
      assert.equal(models.status, 200)
      assert.ok(
        (models.body.llmWarnings as string[]).includes(
          'llm.json: default.provider "local-proxy" is not a mounted provider and was ignored',
        ),
        `missing default warning in ${JSON.stringify(models.body.llmWarnings)}`,
      )
    } finally {
      await host.close()
      await rm(home, { recursive: true, force: true })
    }
  })
})
