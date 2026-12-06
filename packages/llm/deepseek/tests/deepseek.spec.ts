/**
 * DeepSeek provider 的契约测试：请求映射、SSE 聚合、工具调用分片、usage、
 * HTTP 错误、缺失 finish 与取消。全部用注入的 fetch，不联网。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LlmProviderError } from '@new-harness/llm'
import type { ChatRequest, LlmProviderCreateInput, StreamEvent } from '@new-harness/llm'
import {
  DeepSeekProvider,
  createDeepSeekProvider,
  createDeepSeekProviderFromConfig,
  deepseekDescriptor,
  probeDeepSeekModelsFromConfig,
} from '../src/index.ts'

/** 一条 SSE 数据帧。 */
function data(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

/** 用给定的 SSE 文本片段造一个 200 响应。 */
function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** 注入的 fetch：返回固定 SSE，并记录请求。 */
function scriptedFetch(chunks: readonly string[], captured?: { url?: string; init?: RequestInit }): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    if (captured !== undefined) {
      captured.url = String(url)
      captured.init = init
    }
    return sseResponse(chunks)
  }) as typeof fetch
}

/** 收集一次流式调用的全部事件。 */
async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

/**
 * 断言一次流式调用以指定的分类失败结束。
 * @param stream - 待消费的事件流。
 * @param code - 期望的失败码。
 * @returns 捕获到的错误。
 */
async function expectFailure(
  stream: AsyncIterable<StreamEvent>,
  code: string,
): Promise<LlmProviderError> {
  try {
    await collect(stream)
  } catch (error) {
    assert.ok(error instanceof LlmProviderError, `expected LlmProviderError, got ${String(error)}`)
    assert.equal(error.code, code)
    return error
  }
  throw new Error(`expected a LlmProviderError(${code}), but the stream ended`)
}

/** 一个最小请求。 */
function request(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    route: { provider: 'deepseek', model: 'deepseek-chat' },
    messages: [{ role: 'user', content: '你好' }],
    ...overrides,
  }
}

/** 造一份 builder 输入。 */
function createInput(config: LlmProviderCreateInput['config'] = {}): LlmProviderCreateInput {
  return { route: { provider: 'deepseek', model: 'deepseek-chat' }, config }
}

/** 一个固定回一条 done 的 fetch 脚本。 */
function stopChunks(): readonly string[] {
  return [data({ choices: [{ delta: {}, finish_reason: 'stop' }] }), 'data: [DONE]\n\n']
}

/** 取出请求头。 */
function headersOf(captured: { init?: RequestInit }): Headers {
  return new Headers(captured.init?.headers)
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
 * 断言一次探测以指定的分类失败结束。
 * @param probe - 待等待的探测。
 * @param code - 期望的失败码。
 * @returns 捕获到的错误。
 */
async function expectProbeFailure(
  probe: Promise<unknown>,
  code: string,
): Promise<LlmProviderError> {
  try {
    await probe
  } catch (error) {
    assert.ok(error instanceof LlmProviderError, `expected LlmProviderError, got ${String(error)}`)
    assert.equal(error.code, code)
    return error
  }
  throw new Error(`expected a LlmProviderError(${code}), but the probe resolved`)
}

test('text deltas and the done event carry finish reason and usage', async () => {
  const provider = new DeepSeekProvider({ apiKey: 'test-key', fetch: scriptedFetch([
    data({ choices: [{ delta: { content: '你' } }] }),
    data({ choices: [{ delta: { content: '好' } }] }),
    data({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
    'data: [DONE]\n\n',
  ]) })
  const events = await collect(provider.stream(request()))
  assert.deepEqual(events, [
    { type: 'text-delta', text: '你' },
    { type: 'text-delta', text: '好' },
    { type: 'done', finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 2 } },
  ])
})

test('request maps assistant tool calls, tool results, tools and options to the wire', async () => {
  const captured: { url?: string; init?: RequestInit } = {}
  const provider = new DeepSeekProvider({
    apiKey: 'test-key',
    fetch: scriptedFetch([data({ choices: [{ delta: {}, finish_reason: 'stop' }] })], captured),
  })
  await collect(provider.stream(request({
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '读文件' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"a.txt"}' }],
      },
      { role: 'tool', content: 'ok', toolCallId: 'c1' },
    ],
    tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
    maxTokens: 64,
    temperature: 0.2,
    stop: ['END'],
  })))

  assert.equal(captured.url, 'https://api.deepseek.com/chat/completions')
  const body = JSON.parse(String(captured.init?.body)) as Record<string, any>
  assert.equal(body.model, 'deepseek-chat')
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
  assert.equal(body.max_tokens, 64)
  assert.equal(body.temperature, 0.2)
  assert.deepEqual(body.stop, ['END'])
  const assistant = body.messages[2] as Record<string, any>
  assert.equal(assistant.content, null)
  assert.deepEqual(assistant.tool_calls, [{
    id: 'c1',
    type: 'function',
    function: { name: 'read', arguments: '{"path":"a.txt"}' },
  }])
  const toolResult = body.messages[3] as Record<string, any>
  assert.equal(toolResult.tool_call_id, 'c1')
  assert.deepEqual(body.tools, [{
    type: 'function',
    function: { name: 'read', description: 'read a file', parameters: { type: 'object' } },
  }])
})

test('user content blocks map to image_url parts while plain text keeps the string shape', async () => {
  const captured: { url?: string; init?: RequestInit } = {}
  const provider = new DeepSeekProvider({
    apiKey: 'test-key',
    fetch: scriptedFetch([data({ choices: [{ delta: {}, finish_reason: 'stop' }] })], captured),
  })
  const wireMessages = (): unknown => (
    JSON.parse(String(captured.init?.body)) as Record<string, any>
  ).messages

  await collect(provider.stream(request()))
  assert.deepEqual(wireMessages(), [{ role: 'user', content: '你好' }])

  await collect(provider.stream(request({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', mediaType: 'image/jpeg', data: 'BBBB' } as never,
      ],
    }],
  })))
  assert.deepEqual(wireMessages(), [{
    role: 'user',
    content: [
      { type: 'text', text: '看图' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB' } },
    ],
  }])

  await expectFailure(
    provider.stream(request({ messages: [{ role: 'user', content: [] }] })),
    'INVALID_REQUEST',
  )
})

test('fragmented tool calls are assembled in index order', async () => {
  const provider = new DeepSeekProvider({ apiKey: 'test-key', fetch: scriptedFetch([
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '' } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'ls', arguments: '{}' } }] } }] }),
    data({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  ]) })
  const events = await collect(provider.stream(request()))
  assert.deepEqual(events, [
    { type: 'tool-call', callId: 'c1', name: 'read', arguments: '{"path":"a.txt"}' },
    { type: 'tool-call', callId: 'c2', name: 'ls', arguments: '{}' },
    { type: 'done', finishReason: 'tool-calls' },
  ])
})

test('HTTP 401 surfaces as an AUTH LlmProviderError with status and body', async () => {
  const provider = new DeepSeekProvider({
    apiKey: 'test-key',
    fetch: (async () => new Response('unauthorized', { status: 401 })) as typeof fetch,
  })
  const error = await expectFailure(provider.stream(request()), 'AUTH')
  assert.match(error.message, /HTTP 401 unauthorized/)
})

test('HTTP statuses map to stable failure codes', async () => {
  const cases: Array<[number, string, string]> = [
    [403, 'forbidden', 'AUTH'],
    [429, 'slow down', 'RATE_LIMIT'],
    [400, 'maximum context length exceeded', 'CONTEXT_WINDOW'],
    [400, 'tokens too many', 'CONTEXT_WINDOW'],
    [400, 'bad body', 'INVALID_REQUEST'],
    [404, 'missing', 'INVALID_REQUEST'],
    [500, 'boom', 'PROVIDER_ERROR'],
    [503, 'unavailable', 'PROVIDER_ERROR'],
  ]
  for (const [status, body, code] of cases) {
    const provider = new DeepSeekProvider({
      apiKey: 'test-key',
      fetch: (async () => new Response(body, { status })) as typeof fetch,
    })
    const error = await expectFailure(provider.stream(request()), code)
    assert.match(error.message, new RegExp(`HTTP ${status}`), `${status} ${body}`)
  }

  // 网络层失败（fetch 直接抛）归为端点错误。
  const offline = new DeepSeekProvider({
    apiKey: 'test-key',
    fetch: (async () => {
      throw new Error('ECONNREFUSED')
    }) as typeof fetch,
  })
  const error = await expectFailure(offline.stream(request()), 'PROVIDER_ERROR')
  assert.match(error.message, /ECONNREFUSED/)
})

test('a stream without a finish reason is rejected as PROVIDER_ERROR', async () => {
  const provider = new DeepSeekProvider({ apiKey: 'test-key', fetch: scriptedFetch([
    data({ choices: [{ delta: { content: 'hi' } }] }),
    'data: [DONE]\n\n',
  ]) })
  const error = await expectFailure(provider.stream(request()), 'PROVIDER_ERROR')
  assert.match(error.message, /without a finish reason/)
})

test('a malformed SSE event is rejected as PROVIDER_ERROR', async () => {
  const provider = new DeepSeekProvider({ apiKey: 'test-key', fetch: scriptedFetch([
    'data: {not json}\n\n',
  ]) })
  const error = await expectFailure(provider.stream(request()), 'PROVIDER_ERROR')
  assert.match(error.message, /malformed SSE event/)
})

test('a missing api key is MISSING_CREDENTIAL and reported before the request', async () => {
  const provider = new DeepSeekProvider({ apiKeyEnv: 'HARNESS_TEST_MISSING_KEY' })
  const error = await expectFailure(provider.stream(request()), 'MISSING_CREDENTIAL')
  assert.match(error.message, /api key is missing/)
})

test('an aborted signal rejects the stream', async () => {
  const controller = new AbortController()
  const provider = new DeepSeekProvider({
    apiKey: 'test-key',
    fetch: (async (_url: unknown, init?: RequestInit) => {
      const signal = init?.signal
      await new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        if (signal?.aborted === true) reject(new Error('aborted'))
      })
      return sseResponse([])
    }) as typeof fetch,
  })
  const pending = collect(provider.stream(request(), controller.signal))
  controller.abort()
  await assert.rejects(pending, /aborted/)
})

test('createDeepSeekProvider returns a provider', () => {
  assert.ok(createDeepSeekProvider({ apiKey: 'k' }) instanceof DeepSeekProvider)
})

test('null usage chunks are ignored', async () => {
  const provider = new DeepSeekProvider({ apiKey: 'test-key', fetch: scriptedFetch([
    data({ choices: [{ delta: { content: 'hi' } }], usage: null }),
    data({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: null }),
    'data: [DONE]\n\n',
  ]) })
  const events = await collect(provider.stream(request()))
  assert.deepEqual(events, [
    { type: 'text-delta', text: 'hi' },
    { type: 'done', finishReason: 'stop' },
  ])
})

test('the descriptor declares identity, env names and only the two documented models', () => {
  assert.equal(deepseekDescriptor.id, 'deepseek')
  assert.equal(deepseekDescriptor.label, 'DeepSeek')
  assert.equal(deepseekDescriptor.settingsKey, 'llm.deepseek')
  assert.equal(deepseekDescriptor.defaultBaseURL, 'https://api.deepseek.com')
  assert.deepEqual(deepseekDescriptor.baseURLEnv, ['DEEPSEEK_BASE_URL'])
  assert.deepEqual(deepseekDescriptor.apiKeyEnv, ['DEEPSEEK_API_KEY'])
  // 只列 id 与 label：没有证据的 contextWindow 等数值不声明。
  assert.deepEqual(deepseekDescriptor.models, [
    { id: 'deepseek-chat', label: 'DeepSeek Chat' },
    { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
  ])
})

test('createDeepSeekProviderFromConfig resolves baseURL from config, env, then the descriptor default', async () => {
  await withEnv({ DEEPSEEK_BASE_URL: 'https://env.example' }, async () => {
    const captured: { url?: string; init?: RequestInit } = {}
    const provider = createDeepSeekProviderFromConfig(
      createInput({ baseURL: 'https://config.example' }),
      { apiKey: 'k', fetch: scriptedFetch(stopChunks(), captured) },
    )
    await collect(provider.stream(request()))
    assert.equal(captured.url, 'https://config.example/chat/completions')

    const fromEnv: { url?: string; init?: RequestInit } = {}
    const envProvider = createDeepSeekProviderFromConfig(
      createInput(),
      { apiKey: 'k', fetch: scriptedFetch(stopChunks(), fromEnv) },
    )
    await collect(envProvider.stream(request()))
    assert.equal(fromEnv.url, 'https://env.example/chat/completions')
  })

  await withEnv({ DEEPSEEK_BASE_URL: undefined }, async () => {
    const captured: { url?: string; init?: RequestInit } = {}
    const provider = createDeepSeekProviderFromConfig(
      createInput(),
      { apiKey: 'k', fetch: scriptedFetch(stopChunks(), captured) },
    )
    await collect(provider.stream(request()))
    assert.equal(captured.url, 'https://api.deepseek.com/chat/completions')
  })
})

test('createDeepSeekProviderFromConfig reads the key env named by config', async () => {
  await withEnv({ HARNESS_TEST_DEEPSEEK_KEY: 'env-key', DEEPSEEK_API_KEY: undefined }, async () => {
    const captured: { url?: string; init?: RequestInit } = {}
    const provider = createDeepSeekProviderFromConfig(
      createInput({ apiKeyEnv: 'HARNESS_TEST_DEEPSEEK_KEY' }),
      { fetch: scriptedFetch(stopChunks(), captured) },
    )
    await collect(provider.stream(request()))
    assert.equal(headersOf(captured).get('authorization'), 'Bearer env-key')
  })
})

test('reasoningEffort is mapped to reasoning_effort on the wire', async () => {
  const captured: { url?: string; init?: RequestInit } = {}
  const provider = createDeepSeekProviderFromConfig(
    createInput(),
    { apiKey: 'k', fetch: scriptedFetch(stopChunks(), captured) },
  )
  await collect(provider.stream(request({ reasoningEffort: 'high' })))
  const body = JSON.parse(String(captured.init?.body)) as Record<string, unknown>
  assert.equal(body.reasoning_effort, 'high')
})

test('probeDeepSeekModelsFromConfig reads data[].id from GET /models and resolves the base URL', async () => {
  const captured: { url?: string; init?: RequestInit } = {}
  const models = await probeDeepSeekModelsFromConfig(
    createInput({ baseURL: 'https://config.example/' }),
    {
      apiKey: 'k',
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        captured.url = String(url)
        captured.init = init
        return new Response(JSON.stringify({
          data: [
            { id: 'deepseek-chat', object: 'model' },
            { id: 'deepseek-reasoner' },
            { id: '' },
            { object: 'model' },
          ],
        }), { status: 200 })
      }) as typeof fetch,
    },
  )
  assert.equal(captured.url, 'https://config.example/models')
  assert.equal(captured.init?.method, 'GET')
  assert.equal(headersOf(captured).get('authorization'), 'Bearer k')
  assert.deepEqual(models.map((model) => model.id), ['deepseek-chat', 'deepseek-reasoner'])

  await withEnv({ DEEPSEEK_BASE_URL: 'https://env.example' }, async () => {
    const fromEnv: { url?: string } = {}
    await probeDeepSeekModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async (url: string) => {
        fromEnv.url = String(url)
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }) as typeof fetch,
    })
    assert.equal(fromEnv.url, 'https://env.example/models')
  })

  await withEnv({ DEEPSEEK_BASE_URL: undefined }, async () => {
    const fallback: { url?: string } = {}
    await probeDeepSeekModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async (url: string) => {
        fallback.url = String(url)
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }) as typeof fetch,
    })
    assert.equal(fallback.url, 'https://api.deepseek.com/models')
  })
})

test('probe failures are classified: missing key, HTTP status, network and malformed payloads', async () => {
  await expectProbeFailure(
    probeDeepSeekModelsFromConfig(createInput({ apiKeyEnv: 'HARNESS_TEST_MISSING_KEY' })),
    'MISSING_CREDENTIAL',
  )

  await expectProbeFailure(
    probeDeepSeekModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async () => new Response('nope', { status: 401 })) as typeof fetch,
    }),
    'AUTH',
  )
  await expectProbeFailure(
    probeDeepSeekModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async () => new Response('slow down', { status: 429 })) as typeof fetch,
    }),
    'RATE_LIMIT',
  )
  await expectProbeFailure(
    probeDeepSeekModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async () => new Response(JSON.stringify({ error: 'x' }), { status: 200 })) as typeof fetch,
    }),
    'PROVIDER_ERROR',
  )
  await expectProbeFailure(
    probeDeepSeekModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async () => new Response('not json', { status: 200 })) as typeof fetch,
    }),
    'PROVIDER_ERROR',
  )
  await expectProbeFailure(
    probeDeepSeekModelsFromConfig(createInput(), {
      apiKey: 'k',
      fetch: (async () => {
        throw new Error('ECONNREFUSED')
      }) as typeof fetch,
    }),
    'PROVIDER_ERROR',
  )
})

test('the descriptor resolves exact model capabilities from its catalog and config overrides', async () => {
  const resolveModel = deepseekDescriptor.resolveModel
  assert.ok(resolveModel !== undefined, 'descriptor 必须声明 resolveModel 钩子')

  const chat = await resolveModel({ model: 'deepseek-chat', config: {} })
  assert.equal(chat?.label, 'DeepSeek Chat')
  assert.equal(await resolveModel({ model: 'unlisted', config: {} }), undefined)

  // 配置里的同名模型整项覆盖描述目录，不逐字段合并。
  const overridden = await resolveModel({
    model: 'deepseek-chat',
    config: { models: [{ id: 'deepseek-chat', maxOutputTokens: 512 }] },
  })
  assert.equal(overridden?.maxOutputTokens, 512)
  assert.equal(overridden?.label, undefined)

  // 宿主补的模型也能被解析出来。
  const proxy = await resolveModel({ model: 'private-proxy', config: { models: [{ id: 'private-proxy' }] } })
  assert.equal(proxy?.id, 'private-proxy')
})

test('the descriptor exposes a probe for model discovery', () => {
  assert.equal(typeof deepseekDescriptor.probeModels, 'function')
})

test('model discovery times out with PROVIDER_ERROR after timeoutMs', async () => {
  const started = Date.now()
  await assert.rejects(
    probeDeepSeekModelsFromConfig(createInput(), {
      apiKey: 'k',
      timeoutMs: 10,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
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
      }) as typeof fetch,
    }),
    (error: unknown) => {
      assert.ok(error instanceof LlmProviderError)
      assert.equal(error.code, 'PROVIDER_ERROR')
      assert.match(error.message, /deepseek model discovery timed out after 10ms/)
      return true
    },
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1000, `probe waited ${elapsed}ms; it should use the injected timeout`)
})