/**
 * `GET /api/llm` 与 `PUT /api/llm` 的路由契约。
 *
 * 这里只验证 wire 形状与分发：读取、落盘与生效由宿主实现（apps/hostd）。
 * 所以本测试用一组记录调用的回调代替宿主，重点钉住请求体校验（互斥、null 清除、
 * 空串拒绝）与错误状态码映射。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import { createHarnessApi, LlmConfigError } from '../src/index.ts'
import type { HarnessApiOptions, LlmConfigPayload, LlmConfigUpdate } from '../src/index.ts'

/** 固定回复的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'API OK' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/** 一份最小的合法快照；用例按需覆盖字段。 */
const SNAPSHOT: LlmConfigPayload = {
  schemaVersion: 1,
  home: '/tmp/harness-home',
  default: { provider: 'deepseek', model: 'deepseek-chat' },
  providers: [
    {
      id: 'deepseek',
      label: 'DeepSeek',
      baseURL: 'https://api.deepseek.com',
      defaultBaseURL: 'https://api.deepseek.com',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      apiKeyEnvSet: false,
      configured: true,
      models: [{ id: 'deepseek-chat' }],
    },
  ],
  warnings: [],
}

/**
 * 启动 harness 与 API server。
 * @param extra - 额外 API 选项。
 * @returns 地址与关闭函数。
 */
async function boot(extra: Partial<HarnessApiOptions> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-llm-api-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-llm-api-home-'))
  const harness: Harness = await createHarness({ cwd, home, llmFactory: factory })
  const api = createHarnessApi({ harness, ...extra })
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

/**
 * 发一个 JSON 请求。
 * @param url - 目标地址。
 * @param method - HTTP 方法。
 * @param body - 可选 JSON 请求体；字符串按原文发送。
 * @returns 状态码与解析后的响应体。
 */
async function request(
  url: string,
  method: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method,
    ...(body === undefined ? {} : {
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  })
  const text = await response.text()
  return { status: response.status, body: text === '' ? {} : JSON.parse(text) as Record<string, unknown> }
}

test('1) GET /api/llm 原样返回宿主快照', async () => {
  const server = await boot({ readLlmConfig: () => SNAPSHOT })
  try {
    const { status, body } = await request(`${server.url}/api/llm`, 'GET')
    assert.equal(status, 200)
    assert.deepEqual(body, JSON.parse(JSON.stringify(SNAPSHOT)))
  } finally {
    await server.close()
  }
})

test('2) PUT /api/llm 把校验后的增量交给宿主，并回宿主快照', async () => {
  const seen: LlmConfigUpdate[] = []
  const server = await boot({
    saveLlmConfig: async (update) => {
      seen.push(update)
      return SNAPSHOT
    },
  })
  try {
    const { status, body } = await request(`${server.url}/api/llm`, 'PUT', {
      provider: 'deepseek',
      baseURL: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-test-1234',
    })
    assert.equal(status, 200)
    assert.deepEqual(seen, [{ provider: 'deepseek', baseURL: 'http://127.0.0.1:9/v1', apiKey: 'sk-test-1234' }])
    assert.deepEqual(body, JSON.parse(JSON.stringify(SNAPSHOT)))
  } finally {
    await server.close()
  }
})

test('3) apiKey 与 apiKeyEnv 同时给非 null 值 → 400，宿主不被调用', async () => {
  let saved = 0
  const server = await boot({
    saveLlmConfig: async () => {
      saved += 1
      return SNAPSHOT
    },
  })
  try {
    const { status, body } = await request(`${server.url}/api/llm`, 'PUT', {
      provider: 'deepseek',
      apiKey: 'sk-test-1234',
      apiKeyEnv: 'MY_KEY',
    })
    assert.equal(status, 400)
    assert.equal(body.error, 'apiKey and apiKeyEnv are mutually exclusive; set exactly one')
    assert.equal(saved, 0)
  } finally {
    await server.close()
  }
})

test('4) null 表示清除，空串按非法请求拒绝', async () => {
  const seen: LlmConfigUpdate[] = []
  const server = await boot({
    saveLlmConfig: async (update) => {
      seen.push(update)
      return SNAPSHOT
    },
  })
  try {
    const cleared = await request(`${server.url}/api/llm`, 'PUT', { provider: 'deepseek', apiKey: null })
    assert.equal(cleared.status, 200)
    assert.deepEqual(seen, [{ provider: 'deepseek', apiKey: null }])

    const blank = await request(`${server.url}/api/llm`, 'PUT', { provider: 'deepseek', apiKey: '' })
    assert.equal(blank.status, 400)
    assert.equal(blank.body.error, 'apiKey must be a non-empty string or null')
    assert.equal(seen.length, 1)
  } finally {
    await server.close()
  }
})

test('5) 缺 provider、没有可改字段、坏 JSON 都是 400', async () => {
  const server = await boot({ saveLlmConfig: async () => SNAPSHOT })
  try {
    const noProvider = await request(`${server.url}/api/llm`, 'PUT', { apiKey: 'sk-test' })
    assert.equal(noProvider.status, 400)
    assert.equal(noProvider.body.error, 'provider must be a non-empty string')

    const noFields = await request(`${server.url}/api/llm`, 'PUT', { provider: 'deepseek' })
    assert.equal(noFields.status, 400)
    assert.equal(noFields.body.error, 'PUT /api/llm requires at least one of baseURL, apiKey, apiKeyEnv, default, judge')

    const badJson = await request(`${server.url}/api/llm`, 'PUT', '{"provider":')
    assert.equal(badJson.status, 400)
  } finally {
    await server.close()
  }
})

test('6) 宿主拒绝或存储失败时，状态码与原因原样透出', async () => {
  const server = await boot({
    saveLlmConfig: async (update) => {
      if (update.provider === 'missing') throw new LlmConfigError(400, 'unknown llm provider "missing"')
      throw new LlmConfigError(500, 'llm.json: invalid JSON: Unexpected end of JSON input')
    },
  })
  try {
    const rejected = await request(`${server.url}/api/llm`, 'PUT', { provider: 'missing', apiKey: 'k' })
    assert.equal(rejected.status, 400)
    assert.equal(rejected.body.error, 'unknown llm provider "missing"')

    const failed = await request(`${server.url}/api/llm`, 'PUT', { provider: 'deepseek', apiKey: 'k' })
    assert.equal(failed.status, 500)
    assert.match(String(failed.body.error), /llm\.json: invalid JSON/)
  } finally {
    await server.close()
  }
})

test('8) PUT 只带 default 也能提交，宿主拿到规范化后的默认模型', async () => {
  const seen: LlmConfigUpdate[] = []
  const server = await boot({
    saveLlmConfig: async (update) => {
      seen.push(update)
      return SNAPSHOT
    },
  })
  try {
    const saved = await request(`${server.url}/api/llm`, 'PUT', {
      default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
    })
    assert.equal(saved.status, 200)
    assert.deepEqual(seen, [{ default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' } }])

    const cleared = await request(`${server.url}/api/llm`, 'PUT', { default: null })
    assert.equal(cleared.status, 200)
    assert.deepEqual(seen.at(-1), { default: null })
  } finally {
    await server.close()
  }
})

test('9) 非法 default 与“只带 provider”都是 400，宿主不被调用', async () => {
  let saved = 0
  const server = await boot({
    saveLlmConfig: async () => {
      saved += 1
      return SNAPSHOT
    },
  })
  try {
    const blankModel = await request(`${server.url}/api/llm`, 'PUT', {
      default: { provider: 'deepseek', model: ' ' },
    })
    assert.equal(blankModel.status, 400)
    assert.equal(blankModel.body.error, 'default must be { provider, model } with non-empty strings, or null')

    const scalar = await request(`${server.url}/api/llm`, 'PUT', { default: 'deepseek-chat' })
    assert.equal(scalar.status, 400)

    const providerOnly = await request(`${server.url}/api/llm`, 'PUT', { provider: 'deepseek' })
    assert.equal(providerOnly.status, 400)
    assert.equal(providerOnly.body.error, 'PUT /api/llm requires at least one of baseURL, apiKey, apiKeyEnv, default, judge')

    const providerWithDefault = await request(`${server.url}/api/llm`, 'PUT', {
      provider: 'deepseek',
      default: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    assert.equal(providerWithDefault.status, 400)
    assert.equal(providerWithDefault.body.error, 'provider is only used together with baseURL, apiKey or apiKeyEnv')
    assert.equal(saved, 0)
  } finally {
    await server.close()
  }
})

test('10) default 与 provider 配置字段可以在同一次 PUT 里出现', async () => {
  const seen: LlmConfigUpdate[] = []
  const server = await boot({
    saveLlmConfig: async (update) => {
      seen.push(update)
      return SNAPSHOT
    },
  })
  try {
    const saved = await request(`${server.url}/api/llm`, 'PUT', {
      provider: 'deepseek',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      default: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    assert.equal(saved.status, 200)
    assert.deepEqual(seen, [{
      provider: 'deepseek',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      default: { provider: 'deepseek', model: 'deepseek-chat' },
    }])
  } finally {
    await server.close()
  }
})

test('7) 未提供回调时两个方法都不可用', async () => {
  const server = await boot()
  try {
    // 没有 readLlmConfig/saveLlmConfig 的回调时路由不声明，落到统一 404。
    assert.equal((await request(`${server.url}/api/llm`, 'GET')).status, 404)
    assert.equal((await request(`${server.url}/api/llm`, 'PUT', { provider: 'deepseek', apiKey: 'k' })).status, 404)
  } finally {
    await server.close()
  }
})
