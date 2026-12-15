/**
 * 通用 OpenAI 兼容 provider 的契约测试：文本流、请求映射、自定义 base URL 与缺 key。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDeepSeekProvider } from '@new-harness/llm-deepseek'
import { LlmProviderError } from '@new-harness/llm'
import type { ChatRequest, LlmProvider, LlmProviderCreateInput } from '@new-harness/llm'
import {
  createOpenAICompatibleProvider,
  createOpenAIProviderFromConfig,
  openAIDescriptor,
  probeOpenAIModels,
  probeOpenAIModelsFromConfig,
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

/**
 * 断言一次流式调用以指定的分类失败结束。
 * @param provider - 被调用的 provider。
 * @param code - 期望的失败码。
 * @param overrides - 覆盖基础请求的字段。
 * @returns 捕获到的错误。
 */
async function expectFailure(
  provider: LlmProvider,
  code: string,
  overrides: Partial<ChatRequest> = {},
): Promise<LlmProviderError> {
  try {
    for await (const _event of provider.stream(request(overrides))) { /* drain */ }
  } catch (error) {
    assert.ok(error instanceof LlmProviderError, `expected LlmProviderError, got ${String(error)}`)
    assert.equal(error.code, code)
    return error
  }
  throw new Error(`expected a LlmProviderError(${code}), but the stream ended`)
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

/**
 * 在 signal 中止时 reject 一个 `TimeoutError` 的 fetch，模拟 `AbortSignal.timeout()`。
 * @returns 注入用的 fetch。
 */
function timeoutFetch(): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const signal = init?.signal
    assert.ok(signal !== null && signal !== undefined, 'probe must pass an AbortSignal')
    // AbortSignal.timeout 的计时器是 unref 的：挂一个 ref 的保活计时器，
    // 否则事件循环可能在超时触发前结束，测试会被判成挂起。
    const keepAlive = setTimeout(() => {}, 1_000)
    try {
      await new Promise<void>((_resolve, reject) => {
        const abort = () => reject(new DOMException('timeout', 'TimeoutError'))
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      })
    } finally {
      clearTimeout(keepAlive)
    }
    return new Response('unreachable', { status: 500 })
  }) as typeof fetch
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

test('3) 缺 key 报 MISSING_CREDENTIAL，DeepSeek 复用同一实现', async () => {
  const previous = process.env.OPENAI_API_KEY
  delete process.env.OPENAI_API_KEY
  try {
    const provider = createOpenAICompatibleProvider({ baseUrl: 'https://example.test/v1' })
    const error = await expectFailure(provider, 'MISSING_CREDENTIAL')
    assert.match(error.message, /api key is missing/)
  } finally {
    if (previous !== undefined) process.env.OPENAI_API_KEY = previous
  }
  assert.equal(createDeepSeekProvider({ apiKey: 'k' }).constructor.name, 'DeepSeekProvider')
})

test('4) descriptor 声明身份、环境变量名且不列模型', () => {
  assert.equal(openAIDescriptor.id, 'openai')
  assert.equal(openAIDescriptor.label, 'OpenAI 兼容')
  assert.equal(openAIDescriptor.settingsKey, 'llm.openai')
  assert.equal(openAIDescriptor.defaultBaseURL, 'https://api.openai.com/v1')
  assert.deepEqual(openAIDescriptor.baseURLEnv, ['OPENAI_BASE_URL'])
  assert.deepEqual(openAIDescriptor.apiKeyEnv, ['OPENAI_API_KEY'])
  // 目录只有一个来源：端点发现；描述里既不列模型，也不声明能力钩子。
  assert.equal('models' in openAIDescriptor, false)
  assert.equal('resolveModel' in openAIDescriptor, false)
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

test('9) HTTP 状态分类：AUTH / RATE_LIMIT / CONTEXT_WINDOW / INVALID_REQUEST / PROVIDER_ERROR', async () => {
  const cases: Array<[number, string, string]> = [
    [401, 'unauthorized', 'AUTH'],
    [403, 'forbidden', 'AUTH'],
    [429, 'slow down', 'RATE_LIMIT'],
    [400, 'context length exceeded', 'CONTEXT_WINDOW'],
    [400, 'bad body', 'INVALID_REQUEST'],
    [422, 'unprocessable', 'INVALID_REQUEST'],
    [500, 'boom', 'PROVIDER_ERROR'],
    [502, 'bad gateway', 'PROVIDER_ERROR'],
  ]
  for (const [status, body, code] of cases) {
    const provider = createOpenAICompatibleProvider({
      apiKey: 'k',
      baseUrl: 'https://example.test/v1',
      fetch: (async () => new Response(body, { status })) as typeof fetch,
    })
    const error = await expectFailure(provider, code)
    assert.match(error.message, new RegExp(`HTTP ${status}`), `${status} ${body}`)
  }

  // 网络层失败（fetch 直接抛）归为端点错误。
  const offline = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => {
      throw new Error('ECONNREFUSED')
    }) as typeof fetch,
  })
  const error = await expectFailure(offline, 'PROVIDER_ERROR')
  assert.match(error.message, /ECONNREFUSED/)
})

test('10) 缺 finish reason 与坏 SSE 事件都归为 PROVIDER_ERROR', async () => {
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => sse([{ choices: [{ delta: { content: 'hi' } }] }])) as typeof fetch,
  })
  const error = await expectFailure(provider, 'PROVIDER_ERROR')
  assert.match(error.message, /without a finish reason/)

  const malformed = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => new Response('data: {not json}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })) as typeof fetch,
  })
  const malformedError = await expectFailure(malformed, 'PROVIDER_ERROR')
  assert.match(malformedError.message, /malformed SSE event/)
})

test('11) probeOpenAIModels 用 GET /models 解析 data[].id', async () => {
  const captured: Captured = {}
  const models = await probeOpenAIModels({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1/',
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      captured.url = String(url)
      captured.headers = new Headers(init?.headers)
      assert.equal(init?.method, 'GET')
      return new Response(JSON.stringify({
        data: [{ id: 'gpt-a' }, { id: 'gpt-b', object: 'model' }, { id: '  ' }, { object: 'model' }],
      }), { status: 200 })
    }) as typeof fetch,
  })
  assert.equal(captured.url, 'https://example.test/v1/models')
  assert.equal(captured.headers?.get('authorization'), 'Bearer k')
  assert.deepEqual(models.map((model) => model.id), ['gpt-a', 'gpt-b'])
  assert.equal(Object.isFrozen(models), true)
})

test('12) probeOpenAIModelsFromConfig 先看 config.baseURL，再退回环境变量与默认值', async () => {
  const seen: Captured = {}
  const models = await probeOpenAIModelsFromConfig(
    createInput({ baseURL: 'https://config.example/v1' }),
    {
      apiKey: 'k',
      fetch: (async (url: string | URL | Request) => {
        seen.url = String(url)
        return new Response(JSON.stringify({ data: [{ id: 'env-model' }] }), { status: 200 })
      }) as typeof fetch,
    },
  )
  assert.equal(seen.url, 'https://config.example/v1/models')
  assert.deepEqual(models.map((model) => model.id), ['env-model'])

  await withEnv({ OPENAI_BASE_URL: 'https://env.example/v1' }, async () => {
    const fromEnv: Captured = {}
    await probeOpenAIModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async (url: string | URL | Request) => {
        fromEnv.url = String(url)
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }) as typeof fetch,
    })
    assert.equal(fromEnv.url, 'https://env.example/v1/models')
  })

  await withEnv({ OPENAI_BASE_URL: undefined }, async () => {
    const fallback: Captured = {}
    await probeOpenAIModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async (url: string | URL | Request) => {
        fallback.url = String(url)
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }) as typeof fetch,
    })
    assert.equal(fallback.url, 'https://api.openai.com/v1/models')
  })
})

test('13) 探测失败同样分类；descriptor 暴露探测函数', async () => {
  await withEnv({ OPENAI_API_KEY: undefined }, async () => {
    await assert.rejects(
      probeOpenAIModels({ baseUrl: 'https://example.test/v1' }),
      (error: unknown) => {
        assert.ok(error instanceof LlmProviderError)
        assert.equal(error.code, 'MISSING_CREDENTIAL')
        return true
      },
    )
  })

  await assert.rejects(
    probeOpenAIModels({
      apiKey: 'k',
      baseUrl: 'https://example.test/v1',
      fetch: (async () => new Response('nope', { status: 401 })) as typeof fetch,
    }),
    (error: unknown) => {
      assert.ok(error instanceof LlmProviderError)
      assert.equal(error.code, 'AUTH')
      return true
    },
  )

  await assert.rejects(
    probeOpenAIModels({
      apiKey: 'k',
      baseUrl: 'https://example.test/v1',
      fetch: (async () => new Response('not json', { status: 200 })) as typeof fetch,
    }),
    (error: unknown) => {
      assert.ok(error instanceof LlmProviderError)
      assert.equal(error.code, 'PROVIDER_ERROR')
      return true
    },
  )

  await assert.rejects(
    probeOpenAIModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async () => new Response(JSON.stringify({ error: 'x' }), { status: 200 })) as typeof fetch,
    }),
    (error: unknown) => {
      assert.ok(error instanceof LlmProviderError)
      assert.equal(error.code, 'PROVIDER_ERROR')
      assert.match(error.message, /data array/)
      return true
    },
  )

  assert.equal(typeof openAIDescriptor.probeModels, 'function')
})

test('14) 模型探测在 timeoutMs 后超时，报 PROVIDER_ERROR 且文案带毫秒数', async () => {
  const started = Date.now()
  await assert.rejects(
    probeOpenAIModels({
      apiKey: 'k',
      baseUrl: 'https://example.test/v1',
      name: 'openai',
      timeoutMs: 10,
      fetch: timeoutFetch(),
    }),
    (error: unknown) => {
      assert.ok(error instanceof LlmProviderError)
      assert.equal(error.code, 'PROVIDER_ERROR')
      assert.match(error.message, /openai model discovery timed out after 10ms/)
      return true
    },
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1000, `probe waited ${elapsed}ms; it should use the injected timeout`)
})

test('15) stop 映射到 stop，未给出时不出现', async () => {
  const plain: Captured = {}
  await drain(createOpenAIProviderFromConfig(createInput(), {
    apiKey: 'k',
    fetch: capturingFetch(plain),
  }))
  assert.equal(Object.hasOwn(plain.body ?? {}, 'stop'), false)

  const stopping: Captured = {}
  await drain(
    createOpenAIProviderFromConfig(createInput(), { apiKey: 'k', fetch: capturingFetch(stopping) }),
    { stop: ['END', '\n\nUser:'] },
  )
  assert.deepEqual(stopping.body?.stop, ['END', '\n\nUser:'])
})

test('16) descriptor 暴露端点探测；目录只能由发现填充', () => {
  assert.equal(typeof openAIDescriptor.probeModels, 'function')
  assert.equal(openAIDescriptor.resolveModel, undefined, '内置适配器不声明能力钩子')
})

test('17) 纯文本正文保持字符串形状，带图片的 user 正文映射成 text/image_url parts', async () => {
  const captured: Captured = {}
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: capturingFetch(captured),
  })

  await drain(provider)
  assert.deepEqual(captured.body?.messages, [{ role: 'user', content: 'hi' }])

  const blocks = [
    { type: 'text' as const, text: '看图' },
    { type: 'image' as const, mediaType: 'image/png', data: 'AAAA' },
  ]
  await drain(provider, { messages: [{ role: 'user', content: blocks as never }] })
  assert.deepEqual(captured.body?.messages, [{
    role: 'user',
    content: [
      { type: 'text', text: '看图' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ],
  }])
})

test('18) 空块数组与未知块类型按 INVALID_REQUEST 拒绝；tool/assistant 的图片映射成文本占位', async () => {
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => new Response('unreachable', { status: 500 })) as typeof fetch,
  })

  await expectFailure(provider, 'INVALID_REQUEST', {
    messages: [{ role: 'user', content: [] }],
  })
  await expectFailure(provider, 'INVALID_REQUEST', {
    messages: [{ role: 'user', content: [{ type: 'audio', data: 'x' } as never] }],
  })

  // tool 结果与 assistant 回复的 wire 正文只收字符串：图片换成确定性占位，
  // base64 不塞进这些角色。
  const captured: Captured = {}
  const mapping = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: capturingFetch(captured),
  })
  const attachment = { id: 'a'.repeat(64), mediaType: 'image/png' as const, size: 3, sha256: 'a'.repeat(64) }
  await drain(mapping, {
    messages: [
      {
        role: 'assistant',
        content: [{ type: 'text', text: '图：' }, { type: 'image', attachment }],
      },
      {
        role: 'tool',
        toolCallId: 'c1',
        content: [
          { type: 'text', text: '结果' },
          { type: 'image', mediaType: 'image/png', data: 'AAAA' },
        ] as never,
      },
    ],
  })
  assert.deepEqual(captured.body?.messages, [
    { role: 'assistant', content: `图：[image ${attachment.id}]` },
    { role: 'tool', content: '结果[image image/png]', tool_call_id: 'c1' },
  ])
})

test('19) 文件块在任何角色上都映射成 [file <name> at <path>] 文本占位，不报错也不带字节', async () => {
  const captured: Captured = {}
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: capturingFetch(captured),
  })
  const attachment = {
    id: 'b'.repeat(64),
    mediaType: 'text/plain',
    size: 5,
    sha256: 'b'.repeat(64),
    name: 'notes.txt',
    path: `/home/attachments/${'b'.repeat(64)}.txt`,
  }
  await drain(provider, {
    messages: [
      { role: 'user', content: [{ type: 'text', text: '看文件' }, { type: 'file', attachment }] },
      { role: 'assistant', content: [{ type: 'file', attachment }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'file', attachment }] },
    ],
  })
  assert.deepEqual(captured.body?.messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: '看文件' },
        { type: 'text', text: `[file notes.txt at /home/attachments/${'b'.repeat(64)}.txt]` },
      ],
    },
    { role: 'assistant', content: `[file notes.txt at /home/attachments/${'b'.repeat(64)}.txt]` },
    { role: 'tool', content: `[file notes.txt at /home/attachments/${'b'.repeat(64)}.txt]`, tool_call_id: 'c1' },
  ])
})

test('20) 回复 content parts 的 image_url 发 image 事件；非 data URL 报 PROVIDER_ERROR', async () => {
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => sse([{
      choices: [{
        delta: {
          content: [
            { type: 'text', text: '图：' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
        finish_reason: 'stop',
      }],
    }])) as typeof fetch,
  })
  const events: unknown[] = []
  for await (const event of provider.stream(request())) events.push(event)
  assert.deepEqual(events, [
    { type: 'text-delta', text: '图：' },
    { type: 'image', mediaType: 'image/png', data: 'AAAA' },
    { type: 'done', finishReason: 'stop' },
  ])

  const remote = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => sse([{
      choices: [{
        delta: { content: [{ type: 'image_url', image_url: { url: 'https://example.test/cat.png' } }] },
        finish_reason: 'stop',
      }],
    }])) as typeof fetch,
  })
  await assert.rejects(
    async () => {
      for await (const _event of remote.stream(request())) { /* drain */ }
    },
    (error: unknown) => error instanceof LlmProviderError && error.code === 'PROVIDER_ERROR',
  )
})

test('21) reasoning_content 累积成完整推理块并挂在 done 上；默认不回传 wire', async () => {
  // 解析：推理正文按到达顺序累积，随 done 交出完整块，没有 signature。
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => sse([
      { choices: [{ delta: { reasoning_content: '先' } }] },
      { choices: [{ delta: { reasoning_content: '想' } }] },
      { choices: [{ delta: { content: '答案' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])) as typeof fetch,
  })
  const events: unknown[] = []
  for await (const event of provider.stream(request())) events.push(event)
  assert.deepEqual(events, [
    { type: 'text-delta', text: '答案' },
    {
      type: 'done',
      finishReason: 'stop',
      reasoning: [{ type: 'reasoning', text: '先想' }],
    },
  ])

  // 回放：reasoning_content 不回传，assistant 的推理块被丢掉，wire 只剩正文。
  const captured: Captured = {}
  await drain(
    createOpenAICompatibleProvider({
      apiKey: 'k',
      baseUrl: 'https://example.test/v1',
      fetch: capturingFetch(captured),
    }),
    {
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '想' },
            { type: 'text', text: '答复' },
          ],
        },
      ],
    },
  )
  assert.deepEqual(captured.body?.messages, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '答复' },
  ])
  assert.equal(JSON.stringify(captured.body).includes('reasoning_content'), false)
})

test('22) replayReasoning 打开时 assistant 的推理块作为 reasoning_content 回传，其它角色不带', async () => {
  const captured: Captured = {}
  await drain(
    createOpenAICompatibleProvider({
      apiKey: 'k',
      baseUrl: 'https://example.test/v1',
      replayReasoning: true,
      fetch: capturingFetch(captured),
    }),
    {
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '想' },
            { type: 'text', text: '答复' },
          ],
        },
        { role: 'assistant', content: '纯文本' },
        {
          role: 'assistant',
          content: [{ type: 'reasoning', text: '先想' }],
          toolCalls: [{ callId: 'c1', name: 'lookup', arguments: '{}' }],
        },
        { role: 'tool', content: 'ok', toolCallId: 'c1' },
      ],
    },
  )
  assert.deepEqual(captured.body?.messages, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '答复', reasoning_content: '想' },
    { role: 'assistant', content: '纯文本' },
    {
      role: 'assistant',
      content: null,
      reasoning_content: '先想',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
    },
    { role: 'tool', content: 'ok', tool_call_id: 'c1' },
  ])
})

test('23) 网络失败的 cause 进入错误消息：建连超时与多地址失败都带 code', async () => {
  const connectTimeout = new TypeError('fetch failed', {
    cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
  })
  const timedOut = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => {
      throw connectTimeout
    }) as typeof fetch,
  })
  const timeoutError = await expectFailure(timedOut, 'PROVIDER_ERROR')
  // 轨迹要能直接看出是建连超时，而不是所有网络失败都共享一句 fetch failed。
  assert.match(timeoutError.message, /UND_ERR_CONNECT_TIMEOUT/)
  assert.match(timeoutError.message, /Connect Timeout Error/)

  // 多个地址逐个失败时 cause 是 AggregateError：每条原因都要留下。
  const aggregate = new TypeError('fetch failed', {
    cause: new AggregateError([
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:443'), { code: 'ETIMEDOUT' }),
    ]),
  })
  const refused = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => {
      throw aggregate
    }) as typeof fetch,
  })
  const aggregateError = await expectFailure(refused, 'PROVIDER_ERROR')
  assert.match(aggregateError.message, /ECONNREFUSED/)
  assert.match(aggregateError.message, /ETIMEDOUT/)

  // 没有 cause 的错误保持原消息，不拼接空内容。
  const bare = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => {
      throw new Error('ECONNREFUSED')
    }) as typeof fetch,
  })
  const bareError = await expectFailure(bare, 'PROVIDER_ERROR')
  assert.match(bareError.message, /request failed: ECONNREFUSED$/)
})

test('cache usage: OpenAI prompt_tokens_details.cached_tokens 归一成 cacheReadTokens', async () => {
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => sse([
      { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 100, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 60 } } },
    ])) as typeof fetch,
  })
  const events = []
  for await (const event of provider.stream(request())) events.push(event)
  assert.deepEqual((events.at(-1) as { usage?: unknown }).usage, { inputTokens: 100, outputTokens: 4, cacheReadTokens: 60 })
})

test('cache usage: DeepSeek prompt_cache_hit_tokens 归一成 cacheReadTokens', async () => {
  const provider = createOpenAICompatibleProvider({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    fetch: (async () => sse([
      { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 100, completion_tokens: 4, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 } },
    ])) as typeof fetch,
  })
  const events = []
  for await (const event of provider.stream(request())) events.push(event)
  assert.deepEqual((events.at(-1) as { usage?: unknown }).usage, { inputTokens: 100, outputTokens: 4, cacheReadTokens: 80 })
})
