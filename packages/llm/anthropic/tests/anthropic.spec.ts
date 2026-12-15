/**
 * Anthropic provider 的契约测试：文本流、tool_use 聚合、消息映射与缺 key。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LlmProviderError } from '@new-harness/llm'
import type { ChatRequest, LlmProvider, LlmProviderCreateInput } from '@new-harness/llm'
import {
  anthropicDescriptor,
  createAnthropicProvider,
  createAnthropicProviderFromConfig,
  probeAnthropicModels,
  probeAnthropicModelsFromConfig,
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

/** 把事件数组包成 SSE 响应。 */
function sse(events: readonly unknown[], status = 200): Response {
  const text = events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  }), { status, headers: { 'content-type': 'text/event-stream' } })
}

/** 基础请求。 */
function request(messages: ChatRequest['messages'], tools?: ChatRequest['tools']): ChatRequest {
  return {
    route: { provider: 'anthropic', model: 'claude-test' },
    messages,
    ...(tools === undefined ? {} : { tools }),
  }
}

/** 一条 user 消息的基础请求；`overrides` 可覆盖推理力度等字段。 */
function baseRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    route: { provider: 'anthropic', model: 'claude-test' },
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  }
}

/** 造一份 builder 输入。 */
function createInput(config: LlmProviderCreateInput['config'] = {}): LlmProviderCreateInput {
  return { route: { provider: 'anthropic', model: 'claude-test' }, config }
}

/** 记录请求并返回一条最小 end_turn 流的 fetch。 */
function capturingFetch(captured: Captured): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.url = String(url)
    captured.headers = new Headers(init?.headers)
    captured.body = JSON.parse(String(init?.body)) as Record<string, unknown>
    return sse([
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ])
  }) as typeof fetch
}

/** 走完一次完整调用。 */
async function drain(provider: LlmProvider, overrides: Partial<ChatRequest> = {}): Promise<void> {
  for await (const _event of provider.stream(baseRequest(overrides))) { /* drain */ }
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
    for await (const _event of provider.stream(baseRequest(overrides))) { /* drain */ }
  } catch (error) {
    assert.ok(error instanceof LlmProviderError, `expected LlmProviderError, got ${String(error)}`)
    assert.equal(error.code, code)
    return error
  }
  throw new Error(`expected a LlmProviderError(${code}), but the stream ended`)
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
  const provider = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async () => sse([
      { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hel' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ])) as typeof fetch,
  })
  const events = []
  for await (const event of provider.stream(request([{ role: 'user', content: 'hi' }]))) events.push(event)
  assert.deepEqual(events.filter((event) => event.type === 'text-delta').map((event) => event.text), ['hel', 'lo'])
  const done = events.at(-1)
  assert.equal(done?.type, 'done')
  assert.equal(done?.finishReason, 'stop')
  assert.deepEqual(done?.usage, { inputTokens: 3, outputTokens: 2 })
})

test('2) tool_use 增量聚合成 tool-call', async () => {
  const provider = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async () => sse([
      { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call-1', name: 'read_file' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"a.txt"}' } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      { type: 'message_stop' },
    ])) as typeof fetch,
  })
  const events = []
  for await (const event of provider.stream(request([{ role: 'user', content: 'read' }]))) events.push(event)
  const call = events.find((event) => event.type === 'tool-call')
  assert.equal(call?.name, 'read_file')
  assert.equal(call?.callId, 'call-1')
  assert.equal(call?.arguments, '{"path":"a.txt"}')
  assert.equal((events.at(-1) as { finishReason?: string } | undefined)?.finishReason, 'tool-calls')
})

test('3) 请求体拆分 system、映射 tool_use 与 tool_result', async () => {
  let captured: Record<string, unknown> | undefined
  const provider = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async (_url: string, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>
      return sse([
        { type: 'message_start', message: { usage: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ])
    }) as typeof fetch,
  })
  const messages: ChatRequest['messages'] = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', toolCalls: [{ callId: 'c1', name: 'read_file', arguments: '{"path":"a"}' }] },
    { role: 'tool', toolCallId: 'c1', content: 'text' },
    { role: 'tool', toolCallId: 'c2', content: 'text2' },
  ]
  for await (const _event of provider.stream(request(messages))) { /* drain */ }
  assert.equal(captured?.system, 'SYS')
  const wire = captured?.messages as Array<{ role: string; content: unknown }>
  assert.deepEqual(wire[1], {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'a' } },
    ],
  })
  assert.deepEqual(wire[2], {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'c1', content: 'text' },
      { type: 'tool_result', tool_use_id: 'c2', content: 'text2' },
    ],
  })
})

test('4) 缺少 key 报 MISSING_CREDENTIAL', async () => {
  const previous = process.env.ANTHROPIC_API_KEY
  delete process.env.ANTHROPIC_API_KEY
  try {
    const provider = createAnthropicProvider()
    const error = await expectFailure(provider, 'MISSING_CREDENTIAL')
    assert.match(error.message, /api key is missing/)
  } finally {
    if (previous !== undefined) process.env.ANTHROPIC_API_KEY = previous
  }
})

test('5) descriptor 声明身份、环境变量名且不列模型', () => {
  assert.equal(anthropicDescriptor.id, 'anthropic')
  assert.equal(anthropicDescriptor.label, 'Anthropic')
  assert.equal(anthropicDescriptor.settingsKey, 'llm.anthropic')
  assert.equal(anthropicDescriptor.defaultBaseURL, 'https://api.anthropic.com')
  assert.deepEqual(anthropicDescriptor.baseURLEnv, ['ANTHROPIC_BASE_URL'])
  assert.deepEqual(anthropicDescriptor.apiKeyEnv, ['ANTHROPIC_API_KEY'])
  // 目录只有一个来源：端点发现；描述里既不列模型，也不声明能力钩子。
  assert.equal('models' in anthropicDescriptor, false)
  assert.equal('resolveModel' in anthropicDescriptor, false)
})

test('6) 由配置构造：baseURL 与 apiKey 的解析顺序', async () => {
  await withEnv({ ANTHROPIC_BASE_URL: 'https://env.example', ANTHROPIC_API_KEY: undefined }, async () => {
    const fromConfig: Captured = {}
    await drain(createAnthropicProviderFromConfig(
      createInput({ baseURL: 'https://config.example', apiKeyEnv: 'HARNESS_TEST_ANTHROPIC_KEY' }),
      { apiKey: 'explicit', fetch: capturingFetch(fromConfig) },
    ))
    assert.equal(fromConfig.url, 'https://config.example/v1/messages')
    assert.equal(fromConfig.headers?.get('x-api-key'), 'explicit')

    const fromEnv: Captured = {}
    await drain(createAnthropicProviderFromConfig(createInput(), {
      apiKey: 'k',
      fetch: capturingFetch(fromEnv),
    }))
    assert.equal(fromEnv.url, 'https://env.example/v1/messages')
  })
  await withEnv({ ANTHROPIC_BASE_URL: undefined }, async () => {
    const captured: Captured = {}
    await drain(createAnthropicProviderFromConfig(createInput(), {
      apiKey: 'k',
      fetch: capturingFetch(captured),
    }))
    assert.equal(captured.url, 'https://api.anthropic.com/v1/messages')
  })
})

test('7) apiKey 从 config.apiKeyEnv 读取', async () => {
  await withEnv({ HARNESS_TEST_ANTHROPIC_KEY: 'env-key', ANTHROPIC_API_KEY: undefined }, async () => {
    const captured: Captured = {}
    await drain(createAnthropicProviderFromConfig(
      createInput({ apiKeyEnv: 'HARNESS_TEST_ANTHROPIC_KEY' }),
      { fetch: capturingFetch(captured) },
    ))
    assert.equal(captured.headers?.get('x-api-key'), 'env-key')
  })
})

test('8) reasoningEffort 不进 reasoning_effort 字段，而是映射成 thinking block', async () => {
  const captured: Captured = {}
  await drain(
    createAnthropicProviderFromConfig(createInput(), { apiKey: 'k', fetch: capturingFetch(captured) }),
    { reasoningEffort: 'high', maxTokens: 16_384 },
  )
  assert.equal(Object.hasOwn(captured.body ?? {}, 'reasoning_effort'), false)
  assert.deepEqual(captured.body?.thinking, { type: 'enabled', budget_tokens: 8_192 })
})

test('9) HTTP 状态分类：AUTH / RATE_LIMIT / CONTEXT_WINDOW / INVALID_REQUEST / PROVIDER_ERROR', async () => {
  const cases: Array<[number, string, string]> = [
    [401, 'unauthorized', 'AUTH'],
    [403, 'forbidden', 'AUTH'],
    [429, 'slow down', 'RATE_LIMIT'],
    [400, 'prompt is too long: 210000 tokens > 200000', 'CONTEXT_WINDOW'],
    [400, 'bad body', 'INVALID_REQUEST'],
    [422, 'unprocessable', 'INVALID_REQUEST'],
    [500, 'boom', 'PROVIDER_ERROR'],
    [529, 'overloaded', 'PROVIDER_ERROR'],
  ]
  for (const [status, body, code] of cases) {
    const provider = createAnthropicProvider({
      apiKey: 'k',
      fetch: (async () => new Response(body, { status })) as typeof fetch,
    })
    const error = await expectFailure(provider, code)
    assert.match(error.message, new RegExp(`HTTP ${status}`), `${status} ${body}`)
  }

  // 网络层失败（fetch 直接抛）归为端点错误。
  const offline = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async () => {
      throw new Error('ECONNREFUSED')
    }) as typeof fetch,
  })
  const error = await expectFailure(offline, 'PROVIDER_ERROR')
  assert.match(error.message, /ECONNREFUSED/)
})

test('10) 流内 error 事件与坏 SSE、缺 stop reason 都归为可分类失败', async () => {
  const rateLimited = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async () => sse([{
      type: 'error',
      error: { type: 'rate_limit_error', message: 'slow down' },
    }])) as typeof fetch,
  })
  const error = await expectFailure(rateLimited, 'RATE_LIMIT')
  assert.match(error.message, /slow down/)

  const malformed = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async () => new Response('data: {not json}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })) as typeof fetch,
  })
  const malformedError = await expectFailure(malformed, 'PROVIDER_ERROR')
  assert.match(malformedError.message, /malformed SSE event/)

  const noStop = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async () => sse([
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
      { type: 'message_stop' },
    ])) as typeof fetch,
  })
  const noStopError = await expectFailure(noStop, 'PROVIDER_ERROR')
  assert.match(noStopError.message, /without a stop reason/)
})

test('11) probeAnthropicModels 用 GET /v1/models 解析 id 与 display_name', async () => {
  const captured: Captured = {}
  const models = await probeAnthropicModels({
    apiKey: 'k',
    baseUrl: 'https://example.test/',
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      captured.url = String(url)
      captured.headers = new Headers(init?.headers)
      assert.equal(init?.method, 'GET')
      return new Response(JSON.stringify({
        data: [
          { id: 'claude-a', display_name: 'Claude A' },
          { id: 'claude-b' },
          { id: '' },
        ],
      }), { status: 200 })
    }) as typeof fetch,
  })
  assert.equal(captured.url, 'https://example.test/v1/models')
  assert.equal(captured.headers?.get('x-api-key'), 'k')
  assert.equal(captured.headers?.get('anthropic-version'), '2023-06-01')
  assert.deepEqual(models, [
    { id: 'claude-a', label: 'Claude A' },
    { id: 'claude-b' },
  ])
  assert.equal(Object.isFrozen(models), true)
})

test('12) probeAnthropicModelsFromConfig 先看 config.baseURL，再退回环境变量与默认值', async () => {
  const seen: Captured = {}
  await probeAnthropicModelsFromConfig(createInput({ baseURL: 'https://config.example' }), {
    apiKey: 'k',
    fetch: (async (url: string | URL | Request) => {
      seen.url = String(url)
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }) as typeof fetch,
  })
  assert.equal(seen.url, 'https://config.example/v1/models')

  await withEnv({ ANTHROPIC_BASE_URL: 'https://env.example' }, async () => {
    const fromEnv: Captured = {}
    await probeAnthropicModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async (url: string | URL | Request) => {
        fromEnv.url = String(url)
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }) as typeof fetch,
    })
    assert.equal(fromEnv.url, 'https://env.example/v1/models')
  })

  await withEnv({ ANTHROPIC_BASE_URL: undefined }, async () => {
    const fallback: Captured = {}
    await probeAnthropicModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async (url: string | URL | Request) => {
        fallback.url = String(url)
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }) as typeof fetch,
    })
    assert.equal(fallback.url, 'https://api.anthropic.com/v1/models')
  })
})

test('13) 探测失败同样分类；descriptor 暴露探测函数', async () => {
  await withEnv({ ANTHROPIC_API_KEY: undefined }, async () => {
    await assert.rejects(
      probeAnthropicModels(),
      (error: unknown) => {
        assert.ok(error instanceof LlmProviderError)
        assert.equal(error.code, 'MISSING_CREDENTIAL')
        return true
      },
    )
  })

  await assert.rejects(
    probeAnthropicModels({
      apiKey: 'k',
      fetch: (async () => new Response('nope', { status: 401 })) as typeof fetch,
    }),
    (error: unknown) => {
      assert.ok(error instanceof LlmProviderError)
      assert.equal(error.code, 'AUTH')
      return true
    },
  )

  await assert.rejects(
    probeAnthropicModels({
      apiKey: 'k',
      fetch: (async () => new Response('not json', { status: 200 })) as typeof fetch,
    }),
    (error: unknown) => {
      assert.ok(error instanceof LlmProviderError)
      assert.equal(error.code, 'PROVIDER_ERROR')
      return true
    },
  )

  await assert.rejects(
    probeAnthropicModelsFromConfig(createInput(), {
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

  assert.equal(typeof anthropicDescriptor.probeModels, 'function')
})

test('14) 模型探测在 timeoutMs 后超时，报 PROVIDER_ERROR 且文案带毫秒数', async () => {
  const started = Date.now()
  await assert.rejects(
    probeAnthropicModels({
      apiKey: 'k',
      baseUrl: 'https://example.test',
      timeoutMs: 10,
      fetch: timeoutFetch(),
    }),
    (error: unknown) => {
      assert.ok(error instanceof LlmProviderError)
      assert.equal(error.code, 'PROVIDER_ERROR')
      assert.match(error.message, /anthropic model discovery timed out after 10ms/)
      return true
    },
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1000, `probe waited ${elapsed}ms; it should use the injected timeout`)
})

test('15) reasoningEffort 映射成 thinking budget，并按 max_tokens 收敛', async () => {
  const captured: Captured = {}
  const provider = createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(captured) })
  await drain(provider, { reasoningEffort: 'high', maxTokens: 16_384 })

  assert.deepEqual(captured.body?.thinking, { type: 'enabled', budget_tokens: 8_192 })
  assert.equal(captured.body?.max_tokens, 16_384)

  // 预算必须小于 max_tokens：high 的 8K 放不进 4096，收敛到 4095。
  const tight: Captured = {}
  await drain(
    createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(tight) }),
    { reasoningEffort: 'high', maxTokens: 4_096 },
  )
  assert.deepEqual(tight.body?.thinking, { type: 'enabled', budget_tokens: 4_095 })
})

test('16) 无对应档位或预算放不下时保持不映射', async () => {
  const unknown: Captured = {}
  await drain(
    createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(unknown) }),
    { reasoningEffort: 'ultra' },
  )
  assert.equal('thinking' in (unknown.body ?? {}), false)

  // low 的 2K 预算需要 max_tokens 至少 2049；1024 时放不下，不猜更小的档位。
  const tooSmall: Captured = {}
  await drain(
    createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(tooSmall) }),
    { reasoningEffort: 'low', maxTokens: 1_024 },
  )
  assert.equal('thinking' in (tooSmall.body ?? {}), false)

  // 没有 reasoningEffort：请求体不出现 thinking。
  const plain: Captured = {}
  await drain(createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(plain) }))
  assert.equal('thinking' in (plain.body ?? {}), false)
})

test('17) thinking 开启时不发送 temperature，其余情况照常透传', async () => {
  const thinking: Captured = {}
  await drain(
    createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(thinking) }),
    { reasoningEffort: 'low', temperature: 0.2 },
  )
  assert.equal('temperature' in (thinking.body ?? {}), false)
  assert.deepEqual(thinking.body?.thinking, { type: 'enabled', budget_tokens: 2_048 })

  const plain: Captured = {}
  await drain(
    createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(plain) }),
    { temperature: 0.2 },
  )
  assert.equal(plain.body?.temperature, 0.2)
  assert.equal('thinking' in (plain.body ?? {}), false)
})

test('18) stop 映射到 stop_sequences，未给出时不出现', async () => {
  const plain: Captured = {}
  await drain(createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(plain) }))
  assert.equal('stop_sequences' in (plain.body ?? {}), false)

  const stopping: Captured = {}
  await drain(
    createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(stopping) }),
    { stop: ['END', '\n\nHuman:'] },
  )
  assert.deepEqual(stopping.body?.stop_sequences, ['END', '\n\nHuman:'])
})

test('20) 纯文本正文保持字符串形状，带图片的 user 正文映射成 image block', async () => {
  const captured: Captured = {}
  const provider = createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(captured) })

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
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ],
  }])
})

test('21) 空块数组与未知块类型按 INVALID_REQUEST 拒绝；tool/assistant 的图片映射成文本占位', async () => {
  const provider = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async () => new Response('unreachable', { status: 500 })) as typeof fetch,
  })

  await expectFailure(provider, 'INVALID_REQUEST', {
    messages: [{ role: 'user', content: [] }],
  })
  await expectFailure(provider, 'INVALID_REQUEST', {
    messages: [{ role: 'user', content: [{ type: 'audio', data: 'x' } as never] }],
  })

  // tool 结果与 assistant 回复的 wire 形状只收文本：图片换成确定性占位，
  // base64 不塞进这些角色。
  const captured: Captured = {}
  const mapping = createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(captured) })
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
    {
      role: 'assistant',
      content: [{ type: 'text', text: `图：[image ${attachment.id}]` }],
    },
    {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'c1',
        content: '结果[image image/png]',
      }],
    },
  ])
})

test('22) 文件块在任何角色上都映射成 [file <name> at <path>] 文本占位，不报错也不带字节', async () => {
  const captured: Captured = {}
  const provider = createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(captured) })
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
    {
      role: 'assistant',
      content: [{ type: 'text', text: `[file notes.txt at /home/attachments/${'b'.repeat(64)}.txt]` }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'c1', content: `[file notes.txt at /home/attachments/${'b'.repeat(64)}.txt]` }],
    },
  ])
})

test('19) descriptor 暴露端点探测；目录只能由发现填充', () => {
  assert.equal(typeof anthropicDescriptor.probeModels, 'function')
  assert.equal(anthropicDescriptor.resolveModel, undefined, '内置适配器不声明能力钩子')
})

test('24) thinking_delta 与 signature_delta 聚合成完整推理块，随 done 事件返回', async () => {
  const provider = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async () => sse([
      { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先看' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '文件' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '答案' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ])) as typeof fetch,
  })
  const events = []
  for await (const event of provider.stream(request([{ role: 'user', content: 'hi' }]))) events.push(event)
  assert.deepEqual(events.filter((event) => event.type === 'text-delta'), [
    { type: 'text-delta', text: '答案' },
  ])
  assert.deepEqual(events.at(-1), {
    type: 'done',
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 0 },
    reasoning: [{ type: 'reasoning', text: '先看文件', signature: 'sig-1' }],
  })
})

test('25) 回放 thinking：仅在本次开启 thinking 时按 thinking→text→tool_use 顺序回传，跳过无 signature 的块', async () => {
  const messages: ChatRequest['messages'] = [
    { role: 'user', content: 'hi' },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: '推理', signature: 'sig-1' },
        { type: 'reasoning', text: '没签名' },
        { type: 'text', text: '答复' },
      ],
      toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"a"}' }],
    },
    { role: 'tool', toolCallId: 'c1', content: 'r' },
  ]

  const thinking: Captured = {}
  await drain(
    createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(thinking) }),
    { messages, reasoningEffort: 'low', maxTokens: 4_096 },
  )
  const thinkingWire = thinking.body?.messages as Array<{ role: string; content: unknown }>
  assert.deepEqual(thinkingWire[1], {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: '推理', signature: 'sig-1' },
      { type: 'text', text: '答复' },
      { type: 'tool_use', id: 'c1', name: 'read', input: { path: 'a' } },
    ],
  })

  // 本次请求没有开启 thinking：所有 reasoning 块都不回传，wire 形状回到 text + tool_use。
  const plain: Captured = {}
  await drain(
    createAnthropicProvider({ apiKey: 'k', fetch: capturingFetch(plain) }),
    { messages },
  )
  const plainWire = plain.body?.messages as Array<{ role: string; content: unknown }>
  assert.deepEqual(plainWire[1], {
    role: 'assistant',
    content: [
      { type: 'text', text: '答复' },
      { type: 'tool_use', id: 'c1', name: 'read', input: { path: 'a' } },
    ],
  })
})

test('23) 回复里的 image 块发 image 事件；非 base64 source 报 PROVIDER_ERROR', async () => {
  const provider = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async () => sse([
      { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
        },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ])) as typeof fetch,
  })
  const events = []
  for await (const event of provider.stream(request([{ role: 'user', content: 'hi' }]))) events.push(event)
  assert.deepEqual(events.filter((event) => event.type === 'image'), [
    { type: 'image', mediaType: 'image/png', data: 'AAAA' },
  ])
  assert.equal((events.at(-1) as { type?: string } | undefined)?.type, 'done')

  const remote = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async () => sse([
      { type: 'message_start', message: { usage: {} } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'image', source: { type: 'url', data: 'https://example.test/cat.png' } },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    ])) as typeof fetch,
  })
  await assert.rejects(
    async () => {
      for await (const _event of remote.stream(request([{ role: 'user', content: 'hi' }]))) { /* drain */ }
    },
    (error: unknown) => error instanceof LlmProviderError && error.code === 'PROVIDER_ERROR',
  )
})
test('cache usage: Anthropic cache_read/cache_creation 与 delta 输出合并', async () => {
  const provider = createAnthropicProvider({
    apiKey: 'k',
    fetch: (async () => sse([
      {
        type: 'message_start',
        message: { usage: { input_tokens: 50, output_tokens: 0, cache_read_input_tokens: 700, cache_creation_input_tokens: 250 } },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } },
    ])) as typeof fetch,
  })
  const events = []
  for await (const event of provider.stream(baseRequest())) events.push(event)
  assert.deepEqual((events.at(-1) as { usage?: unknown }).usage, {
    inputTokens: 1000,
    outputTokens: 12,
    cacheReadTokens: 700,
    cacheWriteTokens: 250,
  })
})
