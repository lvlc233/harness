/**
 * llm 包的契约测试：注册与注销、重复注册覆盖、请求校验、事件透传、
 * provider 失败归一、回复聚合、请求冻结，以及注册随 fiber 销毁。
 *
 * provider 一律是脚本化的：测试用例决定吐出哪些事件、在哪一步抛错，
 * 不涉及任何真实网络。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import LlmRegistry from '../src/index.ts'
import { LlmError } from '../src/index.ts'
import type {
  ChatRequest,
  FinishReason,
  LlmErrorCode,
  LlmMessage,
  LlmProvider,
  LlmUsage,
  ModelRoute,
  StreamEvent,
  ToolSchema,
} from '../src/index.ts'

const ROUTE: ModelRoute = { provider: 'stub', model: 'stub-1' }

/** 事件流里的一个步骤：要么是事件，要么是要抛出的错误。 */
type Step = StreamEvent | Error

/** 组装一条 `done` 事件；没有 usage 时不带该字段。 */
function done(finishReason: FinishReason, usage?: LlmUsage): StreamEvent {
  return { type: 'done', finishReason, ...(usage === undefined ? {} : { usage }) }
}

/** 组装一条文本增量事件。 */
function text(value: string): StreamEvent {
  return { type: 'text-delta', text: value }
}

/** 组装一条工具调用事件。 */
function toolCall(callId: string, name: string, args: string): StreamEvent {
  return { type: 'tool-call', callId, name, arguments: args }
}

/** 脚本化 provider：按顺序吐出事件，遇到 Error 步骤就抛。 */
function scripted(
  steps: readonly Step[],
  onCall?: (request: ChatRequest, signal?: AbortSignal) => void,
): LlmProvider {
  return {
    async *stream(request, signal) {
      onCall?.(request, signal)
      for (const step of steps) {
        if (step instanceof Error) throw step
        yield step
      }
    },
  }
}

/** 断言错误是带指定错误码的 `LlmError`。 */
function llmError(code: LlmErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof LlmError, `expected LlmError, got ${String(error)}`)
    assert.equal(error.code, code)
    return true
  }
}

/** 拼一个最小合法请求；patch 可覆盖任意字段。 */
function chatRequest(patch: Partial<ChatRequest> = {}): ChatRequest {
  return { route: ROUTE, messages: [{ role: 'user', content: 'hi' }], ...patch }
}

/** 在全新 context 上启动一个 registry。 */
async function boot(): Promise<Context> {
  const ctx = new Context()
  await ctx.use(LlmRegistry)
  return ctx
}

/** 收齐一条流的事件。 */
async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

test('1) register 返回反注册；has 只看 provider，不看 model', async () => {
  const ctx = await boot()
  assert.equal(ctx.llm.has(ROUTE), false)

  const routes: ModelRoute[] = []
  const off = ctx.llm.register('stub', (route) => {
    routes.push(route)
    return scripted([done('stop')])
  })
  assert.equal(ctx.llm.has(ROUTE), true)
  assert.equal(ctx.llm.has({ provider: 'stub', model: 'another-model' }), true)
  assert.equal(ctx.llm.has({ provider: 'other', model: 'stub-1' }), false)

  const reply = await ctx.llm.call(chatRequest())
  assert.equal(reply.finishReason, 'stop')
  assert.deepEqual(routes, [ROUTE])

  off()
  assert.equal(ctx.llm.has(ROUTE), false)
  await assert.rejects(ctx.llm.call(chatRequest()), llmError('LLM_NO_PROVIDER'))
})

test('2) 重复注册后者覆盖；注销被覆盖的注册不回滚', async () => {
  const ctx = await boot()
  const first = ctx.llm.register('stub', () => scripted([text('first'), done('stop')]))
  const second = ctx.llm.register('stub', () => scripted([text('second'), done('stop')]))

  assert.equal((await ctx.llm.call(chatRequest())).text, 'second')

  first()
  assert.equal(ctx.llm.has(ROUTE), true, '注销旧注册不能把新注册一起摘掉')
  assert.equal((await ctx.llm.call(chatRequest())).text, 'second')

  first()
  assert.equal(ctx.llm.has(ROUTE), true, '重复注销同一个注册无副作用')

  second()
  assert.equal(ctx.llm.has(ROUTE), false, '被覆盖的旧注册不会因新注册注销而恢复')
})

test('3) 请求校验失败同步抛 LLM_INVALID_REQUEST，且先于 provider 查找', async () => {
  const ctx = await boot()
  const cases: Array<[string, ChatRequest]> = [
    ['空 provider', chatRequest({ route: { provider: '', model: 'm' } })],
    ['仅空白 provider', chatRequest({ route: { provider: '   ', model: 'm' } })],
    ['空 model', chatRequest({ route: { provider: 'stub', model: '' } })],
    ['空消息列表', chatRequest({ messages: [] })],
    ['tool 消息缺 toolCallId', chatRequest({ messages: [{ role: 'tool', content: 'result' }] })],
    [
      'toolCallId 为空白',
      chatRequest({ messages: [{ role: 'tool', content: 'result', toolCallId: '  ' }] }),
    ],
    ['maxTokens 为 0', chatRequest({ maxTokens: 0 })],
    ['maxTokens 为负', chatRequest({ maxTokens: -3 })],
    ['maxTokens 非整数', chatRequest({ maxTokens: 2.5 })],
    ['temperature 超过上界', chatRequest({ temperature: 2.01 })],
    ['temperature 低于下界', chatRequest({ temperature: -0.01 })],
    ['temperature 为 NaN', chatRequest({ temperature: Number.NaN })],
  ]
  for (const [label, request] of cases) {
    assert.throws(() => ctx.llm.stream(request), llmError('LLM_INVALID_REQUEST'), label)
  }
})

test('4) 校验对 call 同样生效；边界值被接受', async () => {
  const ctx = await boot()
  await assert.rejects(
    ctx.llm.call(chatRequest({ messages: [] })),
    llmError('LLM_INVALID_REQUEST'),
  )

  const seen: ChatRequest[] = []
  ctx.llm.register('stub', () => scripted([done('stop')], (request) => seen.push(request)))

  const valid: ChatRequest = {
    route: ROUTE,
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'assistant', content: '' },
      { role: 'tool', content: 'ok', toolCallId: 'call-1', name: 'read' },
    ],
    maxTokens: 1,
    temperature: 0,
  }
  assert.equal((await ctx.llm.call(valid)).finishReason, 'stop')
  assert.equal((await ctx.llm.call(chatRequest({ temperature: 2 }))).finishReason, 'stop')
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[0], valid)
})

test('5) stream 原样透传 provider 的事件与顺序', async () => {
  const ctx = await boot()
  const steps: Step[] = [
    text('he'),
    text('llo'),
    toolCall('call-1', 'read', '{"path":"a"}'),
    done('tool-calls', { inputTokens: 3, outputTokens: 5 }),
  ]
  ctx.llm.register('stub', () => scripted(steps))

  const events = await collect(ctx.llm.stream(chatRequest()))
  assert.deepEqual(events, steps)
  for (const [index, event] of events.entries()) assert.equal(event, steps[index], '事件对象原样透传')
})

test('6) provider 中途抛错被归一为 LLM_PROVIDER_FAILED，已收到的事件保留', async () => {
  const ctx = await boot()
  const steps: Step[] = [text('partial'), new Error('socket closed')]
  ctx.llm.register('stub', () => scripted(steps))

  const received: StreamEvent[] = []
  let failure: unknown
  await assert.rejects(
    async () => {
      for await (const event of ctx.llm.stream(chatRequest())) received.push(event)
    },
    (error: unknown) => {
      failure = error
      return llmError('LLM_PROVIDER_FAILED')(error)
    },
  )
  assert.deepEqual(received, [steps[0]])
  assert.match((failure as Error).message, /socket closed/)
})

test('7) call 聚合正文、工具调用、结束原因与计量', async () => {
  const ctx = await boot()
  ctx.llm.register('stub', () => scripted([
    text('hel'),
    text('lo'),
    toolCall('call-1', 'read', '{"path":"a"}'),
    toolCall('call-2', 'write', '{"path":"b"}'),
    done('tool-calls', { inputTokens: 11, outputTokens: 7 }),
  ]))

  assert.deepEqual(await ctx.llm.call(chatRequest()), {
    text: 'hello',
    toolCalls: [
      { callId: 'call-1', name: 'read', arguments: '{"path":"a"}' },
      { callId: 'call-2', name: 'write', arguments: '{"path":"b"}' },
    ],
    finishReason: 'tool-calls',
    usage: { inputTokens: 11, outputTokens: 7 },
  })

  ctx.llm.register('stub', () => scripted([text('plain'), done('stop')]))
  assert.deepEqual(await ctx.llm.call(chatRequest()), {
    text: 'plain',
    toolCalls: [],
    finishReason: 'stop',
  })
})

test('8) 缺少 done 事件的流被 call 视为 provider 失败', async () => {
  const ctx = await boot()
  ctx.llm.register('stub', () => scripted([text('dangling')]))
  await assert.rejects(ctx.llm.call(chatRequest()), llmError('LLM_PROVIDER_FAILED'))

  ctx.llm.register('stub', () => scripted([]))
  await assert.rejects(ctx.llm.call(chatRequest()), llmError('LLM_PROVIDER_FAILED'))

  // stream 本身不要求 done：没有 done 时它只是正常结束。
  assert.deepEqual(await collect(ctx.llm.stream(chatRequest())), [])
})

test('9) 进入 provider 的请求被深拷贝并冻结，provider 无法改写调用方数据', async () => {
  const ctx = await boot()
  const messages: LlmMessage[] = [{ role: 'user', content: 'hi' }]
  const tools: ToolSchema[] = [
    { name: 'read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  ]
  const original: ChatRequest = { route: ROUTE, messages, tools, maxTokens: 16, temperature: 0.2 }

  let received: ChatRequest | undefined
  let separate = false
  let frozen = false
  let mutationThrew = false
  ctx.llm.register('stub', () => scripted([done('stop')], (request) => {
    received = request
    separate = request !== original
      && request.route !== original.route
      && request.messages !== messages
      && request.messages[0] !== messages[0]
      && request.tools !== tools
      && request.tools?.[0] !== tools[0]
      && request.tools?.[0]?.parameters !== tools[0].parameters
    frozen = Object.isFrozen(request)
      && Object.isFrozen(request.messages)
      && Object.isFrozen(request.messages[0])
      && Object.isFrozen(request.tools)
      && Object.isFrozen(request.tools?.[0])
      && Object.isFrozen(request.tools?.[0]?.parameters)
    try {
      ;(request.messages[0] as { content: string }).content = 'mutated'
    } catch {
      mutationThrew = true
    }
  }))

  await ctx.llm.call(original)
  assert.equal(separate, true)
  assert.equal(frozen, true)
  assert.equal(mutationThrew, true)
  assert.equal(messages[0].content, 'hi', 'provider 的改写不能落到调用方数据上')
  assert.equal(received?.messages[0].content, 'hi')
  assert.equal(received?.maxTokens, 16)
  assert.equal(received?.temperature, 0.2)
})

test('10) 取消信号原样转交给 provider', async () => {
  const ctx = await boot()
  const signals: Array<AbortSignal | undefined> = []
  ctx.llm.register('stub', () => scripted([done('stop')], (_request, signal) => {
    signals.push(signal)
  }))

  const controller = new AbortController()
  await ctx.llm.call(chatRequest(), { signal: controller.signal })
  await collect(ctx.llm.stream(chatRequest(), { signal: controller.signal }))
  await ctx.llm.call(chatRequest())

  assert.equal(signals.length, 3)
  assert.equal(signals[0], controller.signal)
  assert.equal(signals[1], controller.signal)
  assert.equal(signals[2], undefined)
})

test('11) 未注册 provider 时 stream 同步抛错、call 拒绝；工厂抛错记为期望失败', async () => {
  const ctx = await boot()
  assert.throws(() => ctx.llm.stream(chatRequest()), llmError('LLM_NO_PROVIDER'))
  await assert.rejects(ctx.llm.call(chatRequest()), llmError('LLM_NO_PROVIDER'))
  await assert.rejects(
    ctx.llm.call(chatRequest({ route: { provider: 'missing', model: 'm' } })),
    llmError('LLM_NO_PROVIDER'),
  )

  ctx.llm.register('stub', () => {
    throw new Error('no credentials')
  })
  assert.throws(() => ctx.llm.stream(chatRequest()), llmError('LLM_PROVIDER_FAILED'))
  await assert.rejects(
    ctx.llm.call(chatRequest()),
    (error: unknown) => {
      assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
      assert.match((error as Error).message, /no credentials/)
      return true
    },
  )
})

test('12) 注册绑定在注册方 fiber 上，fiber 销毁时注册被移除', async () => {
  const ctx = new Context()
  await ctx.use(LlmRegistry)

  const fiber = ctx.inject(['llm'], (inner) => {
    inner.llm.register('stub', () => scripted([done('stop')]))
  })
  await fiber
  assert.equal(ctx.llm.has(ROUTE), true)
  assert.equal((await ctx.llm.call(chatRequest())).finishReason, 'stop')

  await fiber.dispose()
  assert.equal(ctx.llm.has(ROUTE), false)
  await assert.rejects(ctx.llm.call(chatRequest()), llmError('LLM_NO_PROVIDER'))
})

test('13) 请求里的非普通对象在拷贝阶段被拒绝，错误消息带路径', async () => {
  const ctx = await boot()
  class Box { readonly value = 1 }

  // 同一次请求里混入 Date、Map 与类实例：拒绝的是它们，不是请求的其它字段。
  assert.throws(
    () => ctx.llm.stream(chatRequest({
      tools: [{
        name: 'read',
        description: 'read a file',
        parameters: { type: 'object', properties: { when: new Date(0), tags: new Map(), box: new Box() } },
      }],
    })),
    (error: unknown) => {
      llmError('LLM_INVALID_REQUEST')(error)
      assert.match((error as Error).message, /request\.tools\[0\]\.parameters\.properties\.when is a Date/)
      return true
    },
  )

  // 三种值各自触发一次，路径指向具体字段，构造器名出现在消息里。
  const cases: Array<[string, unknown]> = [
    ['Date', new Date(0)],
    ['Map', new Map([['k', 'v']])],
    ['Box', new Box()],
  ]
  for (const [label, value] of cases) {
    assert.throws(
      () => ctx.llm.stream(chatRequest({
        tools: [{ name: 'read', description: 'read a file', parameters: { when: value } }],
      })),
      (error: unknown) => {
        llmError('LLM_INVALID_REQUEST')(error)
        assert.match(
          (error as Error).message,
          new RegExp(`request\\.tools\\[0\\]\\.parameters\\.when is a ${label}`),
          label,
        )
        return true
      },
      label,
    )
  }
})
