/**
 * DeepSeek provider 的契约测试：请求映射、SSE 聚合、工具调用分片、usage、
 * HTTP 错误、缺失 finish 与取消。全部用注入的 fetch，不联网。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatRequest, StreamEvent } from '@new-harness/llm'
import { DeepSeekProvider, createDeepSeekProvider } from '../src/index.ts'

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

/** 一个最小请求。 */
function request(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    route: { provider: 'deepseek', model: 'deepseek-chat' },
    messages: [{ role: 'user', content: '你好' }],
    ...overrides,
  }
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
  })))

  assert.equal(captured.url, 'https://api.deepseek.com/chat/completions')
  const body = JSON.parse(String(captured.init?.body)) as Record<string, any>
  assert.equal(body.model, 'deepseek-chat')
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
  assert.equal(body.max_tokens, 64)
  assert.equal(body.temperature, 0.2)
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

test('HTTP failures surface status and body', async () => {
  const provider = new DeepSeekProvider({
    apiKey: 'test-key',
    fetch: (async () => new Response('unauthorized', { status: 401 })) as typeof fetch,
  })
  await assert.rejects(collect(provider.stream(request())), /HTTP 401 unauthorized/)
})

test('a stream without a finish reason is rejected', async () => {
  const provider = new DeepSeekProvider({ apiKey: 'test-key', fetch: scriptedFetch([
    data({ choices: [{ delta: { content: 'hi' } }] }),
    'data: [DONE]\n\n',
  ]) })
  await assert.rejects(collect(provider.stream(request())), /without a finish reason/)
})

test('a missing api key is reported before the request', async () => {
  const provider = new DeepSeekProvider({ apiKeyEnv: 'HARNESS_TEST_MISSING_KEY' })
  await assert.rejects(collect(provider.stream(request())), /api key is missing/)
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