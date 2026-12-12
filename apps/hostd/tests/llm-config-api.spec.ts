/**
 * 模型配置面（`GET/PUT /api/llm`）在真实宿主上的契约。
 *
 * 用真实的 `startHostd` + 一个假的 OpenAI 兼容端点，验证：写 `<home>/llm.json`
 * （含 0600）、互斥 400 且不动文件、坏配置失败且不动文件、保存后新端点与 key
 * 立即用于目录发现、响应里只有掩码。用例清空三个内置 provider 的 key 环境变量，
 * 保证探测只打本机假端点，不联网。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startHostd } from '../src/hostd.ts'
import type { Hostd } from '../src/hostd.ts'

/** 测试里写进 llm.json 的 key；断言响应里不出现它。 */
const API_KEY = 'sk-test-9f3a2b7c1d4e'

/** `GET /api/llm` 响应里一个 provider 的形状（只断言用到的字段）。 */
interface LlmProviderRow {
  id: string
  baseURL?: string
  apiKeyEnv?: string
  apiKeyEnvSet?: boolean
  apiKeyMasked?: string
  configured: boolean
  catalogError?: string
  models: { id: string }[]
}

/**
 * 启动一个假的 OpenAI 兼容端点：`GET /v1/models` 返回固定目录，并记录鉴权头。
 * @returns baseURL、收到的鉴权头与关闭函数。
 */
async function fakeEndpoint(): Promise<{ baseURL: string; auths: string[]; close: () => Promise<void> }> {
  const auths: string[] = []
  const server: Server = createServer((request, response) => {
    auths.push(request.headers.authorization ?? '')
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      response.end(JSON.stringify({ data: [{ id: 'fake-chat' }, { id: 'fake-reasoner' }] }))
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { message: 'not found' } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    auths,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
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
 * 在 run 期间清空内置 provider 的 key 环境变量，让探测不离开本机。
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
 * 起一个宿主；用例结束时删掉临时目录。
 * @returns 宿主、home 与关闭函数。
 */
async function boot(): Promise<{ host: Hostd; home: string; close: () => Promise<void> }> {
  const home = await mkdtemp(join(tmpdir(), 'hostd-llm-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'hostd-llm-cwd-'))
  const host = await startHostd({ port: 0, home, cwd })
  return {
    host,
    home,
    close: async () => {
      await host.close()
      await rm(home, { recursive: true, force: true })
      await rm(cwd, { recursive: true, force: true })
    },
  }
}

/**
 * 读 home 下的 llm.json。
 * @param home - harness home。
 * @returns 文件文本与解析结果。
 */
async function readLlm(home: string): Promise<{ text: string; json: any }> {
  const text = await readFile(join(home, 'llm.json'), 'utf8')
  return { text, json: JSON.parse(text) }
}

/** 取一个 provider 行。 */
function providerRow(body: any, id: string): LlmProviderRow {
  const row = (body.providers as LlmProviderRow[]).find((entry) => entry.id === id)
  assert.ok(row !== undefined, `provider "${id}" missing from /api/llm: ${JSON.stringify(body)}`)
  return row
}

test('1) 保存端点与 key：写入文件（POSIX 0600）、响应只有掩码、目录立即用新端点发现', async (t) => {
  await withoutProviderKeys(async () => {
    const endpoint = await fakeEndpoint()
    const { host, home, close } = await boot()
    try {
      const before = await call(host.url, '/api/llm')
      assert.equal(before.status, 200)
      assert.equal(before.body.schemaVersion, 1)
      const initial = providerRow(before.body, 'deepseek')
      assert.equal(initial.apiKeyMasked, undefined)
      assert.equal(initial.models.length, 0)
      // 没有 key 也没有端点：发现明确失败，不伪造空目录为成功。
      assert.match(String(initial.catalogError), /api key is missing/i)

      const saved = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { provider: 'deepseek', baseURL: endpoint.baseURL, apiKey: API_KEY },
      })
      assert.equal(saved.status, 200)
      const row = providerRow(saved.body, 'deepseek')
      assert.equal(row.baseURL, endpoint.baseURL)
      assert.equal(row.apiKeyMasked, 'sk-••••1d4e')
      assert.deepEqual(row.models.map((model) => model.id), ['fake-chat', 'fake-reasoner'])
      // 响应原文里没有任何位置的明文 key。
      assert.ok(!saved.text.includes(API_KEY))
      // 探测用的是刚存下来的 key，不是环境变量。
      assert.equal(endpoint.auths.at(-1), `Bearer ${API_KEY}`)

      const file = await readLlm(home)
      assert.equal(file.json.providers.deepseek.apiKey, API_KEY)
      assert.equal(file.json.providers.deepseek.baseURL, endpoint.baseURL)
      assert.equal(file.json.schemaVersion, 1)
      if (process.platform === 'win32') {
        // 平台事实：Node 在 Windows 上无法表达 POSIX 权限位（stat 只能看到 666），
        // 文件私密性由 <home> 目录 ACL 决定。这里不把 Windows 断言成 0600。
        t.diagnostic('Windows 无 POSIX 权限位：文件 mode 由平台固定为 0666，私密性来自 <home> 目录 ACL；0600 由 POSIX 断言覆盖')
        assert.ok((await stat(join(home, 'llm.json'))).isFile())
      } else {
        assert.equal((await stat(join(home, 'llm.json'))).mode & 0o777, 0o600)
      }

      // 再读一次：GET 也不会回明文，且目录来自同一个端点。
      const after = await call(host.url, '/api/llm')
      assert.equal(after.status, 200)
      assert.ok(!after.text.includes(API_KEY))
      assert.deepEqual(providerRow(after.body, 'deepseek').models.map((model) => model.id), [
        'fake-chat',
        'fake-reasoner',
      ])
    } finally {
      await close()
      await endpoint.close()
    }
  })
})

test('2) apiKey 与 apiKeyEnv 同时写 → 400，且不改文件', async () => {
  await withoutProviderKeys(async () => {
    const endpoint = await fakeEndpoint()
    const { host, home, close } = await boot()
    try {
      const saved = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { provider: 'deepseek', baseURL: endpoint.baseURL, apiKey: API_KEY },
      })
      assert.equal(saved.status, 200)
      const before = await readLlm(home)

      const rejected = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { provider: 'deepseek', apiKey: 'sk-other-000000', apiKeyEnv: 'MY_KEY' },
      })
      assert.equal(rejected.status, 400)
      assert.equal(rejected.text.includes('sk-other-000000'), false)
      assert.match(String(rejected.body.error), /apiKey and apiKeyEnv are mutually exclusive/)

      const after = await readLlm(home)
      assert.equal(after.text, before.text)
    } finally {
      await close()
      await endpoint.close()
    }
  })
})

test('3) 非法 baseURL → 400，文件与生效配置都不变', async () => {
  await withoutProviderKeys(async () => {
    const endpoint = await fakeEndpoint()
    const { host, home, close } = await boot()
    try {
      assert.equal((await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { provider: 'deepseek', baseURL: endpoint.baseURL, apiKey: API_KEY },
      })).status, 200)
      const before = await readLlm(home)

      const rejected = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { provider: 'deepseek', baseURL: 'ftp://example.com' },
      })
      assert.equal(rejected.status, 400)
      assert.match(String(rejected.body.error), /baseURL must start with/)

      assert.equal((await readLlm(home)).text, before.text)
      const row = providerRow((await call(host.url, '/api/llm')).body, 'deepseek')
      assert.equal(row.baseURL, endpoint.baseURL)
    } finally {
      await close()
      await endpoint.close()
    }
  })
})

test('4) 坏 llm.json 拒绝保存，不覆盖原文件', async () => {
  await withoutProviderKeys(async () => {
    const { host, home, close } = await boot()
    try {
      const broken = '{"schemaVersion":1,"providers":{'
      await writeFile(join(home, 'llm.json'), broken, 'utf8')

      const rejected = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { provider: 'deepseek', apiKey: API_KEY },
      })
      assert.equal(rejected.status, 500)
      assert.match(String(rejected.body.error), /llm\.json: invalid JSON/)
      assert.equal(await readFile(join(home, 'llm.json'), 'utf8'), broken)
    } finally {
      await close()
    }
  })
})

test('5) apiKey: null 清掉 key：文件里没有 key、响应没有掩码、发现报缺凭据', async () => {
  await withoutProviderKeys(async () => {
    const endpoint = await fakeEndpoint()
    const { host, home, close } = await boot()
    try {
      assert.equal((await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { provider: 'deepseek', baseURL: endpoint.baseURL, apiKey: API_KEY },
      })).status, 200)

      const cleared = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { provider: 'deepseek', apiKey: null },
      })
      assert.equal(cleared.status, 200)
      const row = providerRow(cleared.body, 'deepseek')
      assert.equal(row.apiKeyMasked, undefined)
      assert.match(String(row.catalogError), /api key is missing/i)

      const file = await readLlm(home)
      assert.equal(file.json.providers.deepseek.apiKey, undefined)
      assert.equal(file.json.providers.deepseek.baseURL, endpoint.baseURL)
    } finally {
      await close()
      await endpoint.close()
    }
  })
})

test('6) 未知 provider → 400，不改文件', async () => {
  await withoutProviderKeys(async () => {
    const { host, home, close } = await boot()
    try {
      const rejected = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { provider: 'nope', apiKey: API_KEY },
      })
      assert.equal(rejected.status, 400)
      assert.equal(rejected.body.error, 'unknown llm provider "nope"')
      assert.equal(await stat(join(home, 'llm.json')).then(() => true).catch(() => false), false)
    } finally {
      await close()
    }
  })
})

test('7) 判定者模型：能写、能读回、改端点时原样保留、能清除，未知 provider 与缺字段都 400', async () => {
  await withoutProviderKeys(async () => {
    const { host, home, close } = await boot()
    try {
      const saved = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { judge: { provider: 'deepseek', model: 'deepseek-reasoner' } },
      })
      assert.equal(saved.status, 200)
      assert.deepEqual(saved.body.judge, { provider: 'deepseek', model: 'deepseek-reasoner' })
      assert.deepEqual((await readLlm(home)).json.judge, { provider: 'deepseek', model: 'deepseek-reasoner' })

      // 只改端点：读-改-写不能把 judge 那一行顺手删掉。
      const endpointSaved = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { provider: 'deepseek', apiKey: API_KEY },
      })
      assert.equal(endpointSaved.status, 200)
      assert.deepEqual(endpointSaved.body.judge, { provider: 'deepseek', model: 'deepseek-reasoner' })
      assert.deepEqual((await readLlm(home)).json.judge, { provider: 'deepseek', model: 'deepseek-reasoner' })

      // GET 与 PUT 同形状：页面刷新后读到的是同一份。
      const read = await call(host.url, '/api/llm')
      assert.deepEqual(read.body.judge, { provider: 'deepseek', model: 'deepseek-reasoner' })

      // 缺 model 与未知 provider 都拒绝，且不动文件。
      const missing = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { judge: { provider: 'deepseek' } },
      })
      assert.equal(missing.status, 400)
      assert.match(String(missing.body.error), /judge must be \{ provider, model \}/)
      const unknown = await call(host.url, '/api/llm', {
        method: 'PUT',
        body: { judge: { provider: 'nope', model: 'm' } },
      })
      assert.equal(unknown.status, 400)
      assert.equal(unknown.body.error, 'unknown llm provider "nope"')
      assert.deepEqual((await readLlm(home)).json.judge, { provider: 'deepseek', model: 'deepseek-reasoner' })

      // 清除：不写了，判定回到跟干活同一条路由。
      const cleared = await call(host.url, '/api/llm', { method: 'PUT', body: { judge: null } })
      assert.equal(cleared.status, 200)
      assert.equal(cleared.body.judge, undefined)
      assert.equal((await readLlm(home)).json.judge, undefined)
    } finally {
      await close()
    }
  })
})
