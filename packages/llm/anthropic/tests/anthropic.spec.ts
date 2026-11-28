/**
 * Anthropic provider 的契约测试：文本流、tool_use 聚合、消息映射与缺 key。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatRequest, LlmProvider, LlmProviderCreateInput } from '@new-harness/llm'
import {
  anthropicDescriptor,
  createAnthropicProvider,
  createAnthropicProviderFromConfig,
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

test('4) 缺少 key 报错', async () => {
  const previous = process.env.ANTHROPIC_API_KEY
  delete process.env.ANTHROPIC_API_KEY
  try {
    const provider = createAnthropicProvider()
    await assert.rejects(async () => {
      for await (const _event of provider.stream(request([{ role: 'user', content: 'hi' }]))) { /* drain */ }
    }, /api key is missing/)
  } finally {
    if (previous !== undefined) process.env.ANTHROPIC_API_KEY = previous
  }
})

test('5) descriptor 声明身份、环境变量名与空模型目录', () => {
  assert.equal(anthropicDescriptor.id, 'anthropic')
  assert.equal(anthropicDescriptor.label, 'Anthropic')
  assert.equal(anthropicDescriptor.settingsKey, 'llm.anthropic')
  assert.equal(anthropicDescriptor.defaultBaseURL, 'https://api.anthropic.com')
  assert.deepEqual(anthropicDescriptor.baseURLEnv, ['ANTHROPIC_BASE_URL'])
  assert.deepEqual(anthropicDescriptor.apiKeyEnv, ['ANTHROPIC_API_KEY'])
  assert.deepEqual(anthropicDescriptor.models, [])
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

test('8) reasoningEffort 不映射到 wire（Known Limitations）', async () => {
  const captured: Captured = {}
  await drain(
    createAnthropicProviderFromConfig(createInput(), { apiKey: 'k', fetch: capturingFetch(captured) }),
    { reasoningEffort: 'high' },
  )
  assert.equal(Object.hasOwn(captured.body ?? {}, 'reasoning_effort'), false)
  assert.equal(Object.hasOwn(captured.body ?? {}, 'thinking'), false)
})
