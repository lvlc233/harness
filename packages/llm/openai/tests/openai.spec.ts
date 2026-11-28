/**
 * 通用 OpenAI 兼容 provider 的契约测试：文本流、请求映射、自定义 base URL 与缺 key。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDeepSeekProvider } from '@new-harness/llm-deepseek'
import type { ChatRequest, LlmProvider, LlmProviderCreateInput } from '@new-harness/llm'
import {
  createOpenAICompatibleProvider,
  createOpenAIProviderFromConfig,
  openAIDescriptor,
} from '../src/index.ts'

/** 一次请求的捕获结果。 */
interface Captured {
  /** 请求 URL。 */
  url?: string
  /** 请求头。 */
  headers?: Headers
  /** 解析后的请求体。 */
  body?: Record<string, unknown>
}

/** 把 chunk 数组包成 SSE 响应。 */
function sse(chunks: readonly unknown[]): Response {
  const text = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** 基础请求。 */
function request(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    route: { provider: 'openai', model: 'gpt-test' },
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  }
}

/** 记录请求并返回固定文本流的 fetch。 */
function capturingFetch(captured: Captured): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.url = String(url)
    captured.headers = new Headers(init?.headers)
    captured.body = JSON.parse(String(init?.body)) as Record<string, unknown>
    return sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }])
  }) as typeof fetch
}

/** 走完一次完整调用。 */
async function drain(provider: LlmProvider, overrides: Partial<ChatRequest> = {}): Promise<void> {
  for await (const _event of provider.stream(request(overrides))) { /* drain */ }
}

/** 造一份 builder 输入。 */
function createInput(config: LlmProviderCreateInput['config'] = {}): LlmProviderCreateInput {
  return { route: { provider: 'openai', model: 'gpt-test' }, config }
}

/**
 * 在临时环境变量下执行一段代码，结束后恢复原值（undefined 表示删除）。
 * @param values - 变量名到临时值的映射。
 * @param run - 要执行的代码。
 * @returns 代码的返回值。
 */
async function withEnv<T>(values: Readonly<Record<string, string | undefined>>, run: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>()
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, process.env[name])
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try {
    return await run()
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

test('1) 文本增量与 usage', async () => {
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => sse([
      { choices: [{ delta: { content: 'he' } }] },
      { choices: [{ delta: { content: 'llo' }, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 2, completion_tokens: 3 } },
    ])) as typeof fetch,
  })
  const events = []
  for await (const event of provider.stream(request())) events.push(event)
  assert.deepEqual(events.filter((event) => event.type === 'text-delta').map((event) => event.text), ['he', 'llo'])
  assert.equal((events.at(-1) as { finishReason?: string }).finishReason, 'stop')
  assert.deepEqual((events.at(-1) as { usage?: unknown }).usage, { inputTokens: 2, outputTokens: 3 })
})

test('2) 自定义 base URL、请求头与 body', async () => {
  let captured: { url: string; headers: Headers; body: Record<string, unknown> } | undefined
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'http://localhost:11434/v1/',
    headers: { 'x-custom': 'yes' },
    fetch: (async (url: string, init?: RequestInit) => {
      captured = {
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      }
      return sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }])
    }) as typeof fetch,
  })
  for await (const _event of provider.stream(request())) { /* drain */ }
  assert.equal(captured?.url, 'http://localhost:11434/v1/chat/completions')
  assert.equal(captured?.headers.get('authorization'), 'Bearer k')
  assert.equal(captured?.headers.get('x-custom'), 'yes')
  assert.equal(captured?.body.model, 'gpt-test')
})

test('3) 缺 key 报错，DeepSeek 复用同一实现', async () => {
  const previous = process.env.OPENAI_API_KEY
  delete process.env.OPENAI_API_KEY
  try {
    const provider = createOpenAICompatibleProvider({ baseUrl: 'https://example.test/v1' })
    await assert.rejects(async () => {
      for await (const _event of provider.stream(request())) { /* drain */ }
    }, /api key is missing/)
  } finally {
    if (previous !== undefined) process.env.OPENAI_API_KEY = previous
  }
  assert.equal(createDeepSeekProvider({ apiKey: 'k' }).constructor.name, 'DeepSeekProvider')
})

test('4) descriptor 声明身份、环境变量名与空模型目录', () => {
  assert.equal(openAIDescriptor.id, 'openai')
  assert.equal(openAIDescriptor.label, 'OpenAI 兼容')
  assert.equal(openAIDescriptor.settingsKey, 'llm.openai')
  assert.equal(openAIDescriptor.defaultBaseURL, 'https://api.openai.com/v1')
  assert.deepEqual(openAIDescriptor.baseURLEnv, ['OPENAI_BASE_URL'])
  assert.deepEqual(openAIDescriptor.apiKeyEnv, ['OPENAI_API_KEY'])
  assert.deepEqual(openAIDescriptor.models, [])
})

test('5) 由配置构造：config.baseURL 覆盖环境变量与默认值', async () => {
  await withEnv({ OPENAI_BASE_URL: 'https://env.example/v1' }, async () => {
    const captured: Captured = {}
    await drain(createOpenAIProviderFromConfig(
      createInput({ baseURL: 'https://config.example/v1' }),
      { apiKey: 'k', fetch: capturingFetch(captured) },
    ))
    assert.equal(captured.url, 'https://config.example/v1/chat/completions')
  })
})

test('6) 未给 config.baseURL 时先读 OPENAI_BASE_URL，再退回描述默认值', async () => {
  await withEnv({ OPENAI_BASE_URL: 'https://env.example/v1/' }, async () => {
    const captured: Captured = {}
    await drain(createOpenAIProviderFromConfig(createInput(), {
      apiKey: 'k',
      fetch: capturingFetch(captured),
    }))
    assert.equal(captured.url, 'https://env.example/v1/chat/completions')
  })
  await withEnv({ OPENAI_BASE_URL: undefined }, async () => {
    const captured: Captured = {}
    await drain(createOpenAIProviderFromConfig(createInput(), {
      apiKey: 'k',
      fetch: capturingFetch(captured),
    }))
    assert.equal(captured.url, 'https://api.openai.com/v1/chat/completions')
  })
})

test('7) apiKey 从 config.apiKeyEnv 读取，显式 apiKey 优先', async () => {
  await withEnv({ HARNESS_TEST_OPENAI_KEY: 'env-key', OPENAI_API_KEY: undefined }, async () => {
    const fromEnv: Captured = {}
    await drain(createOpenAIProviderFromConfig(
      createInput({ apiKeyEnv: 'HARNESS_TEST_OPENAI_KEY' }),
      { fetch: capturingFetch(fromEnv) },
    ))
    assert.equal(fromEnv.headers?.get('authorization'), 'Bearer env-key')

    const explicit: Captured = {}
    await drain(createOpenAIProviderFromConfig(
      createInput({ apiKeyEnv: 'HARNESS_TEST_OPENAI_KEY' }),
      { apiKey: 'explicit-key', fetch: capturingFetch(explicit) },
    ))
    assert.equal(explicit.headers?.get('authorization'), 'Bearer explicit-key')
  })
})

test('8) reasoningEffort 映射到 reasoning_effort，未给出时不出现', async () => {
  const plain: Captured = {}
  await drain(createOpenAIProviderFromConfig(createInput(), {
    apiKey: 'k',
    fetch: capturingFetch(plain),
  }))
  assert.equal(Object.hasOwn(plain.body ?? {}, 'reasoning_effort'), false)

  const reasoned: Captured = {}
  await drain(
    createOpenAIProviderFromConfig(createInput(), { apiKey: 'k', fetch: capturingFetch(reasoned) }),
    { reasoningEffort: 'high' },
  )
  assert.equal(reasoned.body?.reasoning_effort, 'high')
})
