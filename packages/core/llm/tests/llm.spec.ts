/**
 * llm 包的契约测试：注册与注销、重复注册覆盖、请求校验、事件透传、
 * provider 失败归一、回复聚合、请求冻结、注册随 fiber 销毁，以及
 * 按描述挂载 provider、配置诊断、目录合并与调用参数组装。
 *
 * provider 一律是脚本化的：测试用例决定吐出哪些事件、在哪一步抛错，
 * 不涉及任何真实网络。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import LlmRegistry from '../src/index.ts'
import { LlmError, LlmProviderError, mergeModelCatalog } from '../src/index.ts'
import type {
  ChatRequest,
  FinishReason,
  LlmErrorCode,
  LlmMessage,
  LlmModelInfo,
  LlmModelResolveInput,
  LlmProvider,
  LlmProviderBuilder,
  LlmProviderConfig,
  LlmProviderCreateInput,
  LlmProviderDescriptor,
  LlmUsage,
  ModelRoute,
  StreamEvent,
  ToolSchema,
} from '../src/index.ts'

const ROUTE: ModelRoute = { provider: 'stub', model: 'stub-1' }

/** 测试用的静态模型目录：stub-1 声明力度与输出上限，stub-2 只声明 id。 */
const CATALOG: readonly LlmModelInfo[] = [
  {
    id: 'stub-1',
    label: 'Stub One',
    contextWindow: 8192,
    maxOutputTokens: 256,
    reasoningEfforts: [{ id: 'low' }, { id: 'high', label: 'High' }],
    inputModalities: ['text'],
    systemPromptUpdate: 'in-history',
  },
  { id: 'stub-2', label: 'Stub Two' },
]

/** 拼一份合法 provider 描述；patch 可覆盖任意字段。 */
function stubDescriptor(patch: Partial<LlmProviderDescriptor> = {}): LlmProviderDescriptor {
  return {
    id: 'stub',
    label: 'Stub',
    settingsKey: 'stub',
    defaultBaseURL: 'https://api.stub.test',
    baseURLEnv: ['STUB_BASE_URL'],
    apiKeyEnv: ['STUB_API_KEY'],
    models: CATALOG,
    ...patch,
  }
}

/**
 * 按 CATALOG 与配置覆盖回答的能力钩子，模拟适配器现场解析模型。
 * @param input - 要解析的模型名与当前生效的配置。
 * @returns 命中的模型能力；未命中时为 undefined。
 */
async function catalogResolver(input: LlmModelResolveInput): Promise<LlmModelInfo | undefined> {
  return mergeModelCatalog(CATALOG, input.config.models).find((model) => model.id === input.model)
}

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
    ['stop 为空数组', chatRequest({ stop: [] })],
    ['stop 元素为空串', chatRequest({ stop: [''] })],
    ['stop 元素为空白', chatRequest({ stop: ['  '] })],
    ['stop 不是数组', chatRequest({ stop: 'STOP' as never })],
    ['正文为数值', chatRequest({ messages: [{ role: 'user', content: 42 as never }] })],
    ['内容块数组为空', chatRequest({ messages: [{ role: 'user', content: [] }] })],
    [
      '未知内容块类型',
      chatRequest({ messages: [{ role: 'user', content: [{ type: 'video' } as never] }] }),
    ],
    [
      'text 块缺 text',
      chatRequest({ messages: [{ role: 'user', content: [{ type: 'text' } as never] }] }),
    ],
    [
      'image 块缺 data',
      chatRequest({
        messages: [{ role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: '' }] }],
      }),
    ],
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
    stop: ['STOP'],
  }
  assert.equal((await ctx.llm.call(valid)).finishReason, 'stop')
  assert.equal((await ctx.llm.call(chatRequest({ temperature: 2 }))).finishReason, 'stop')
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[0], valid)
})

test('4b) 内容块通过校验，块数组原样（深拷贝后冻结）交给 provider', async () => {
  const ctx = await boot()
  const seen: ChatRequest[] = []
  ctx.llm.register('stub', () => scripted([done('stop')], (request) => seen.push(request)))

  const blocks = [
    { type: 'text' as const, text: '看图' },
    { type: 'image' as const, mediaType: 'image/png', data: 'AAAA' },
  ]
  await ctx.llm.call(chatRequest({ messages: [{ role: 'user', content: blocks }] }))

  assert.deepEqual(seen[0]?.messages[0]?.content, blocks)
  assert.ok(Object.isFrozen(seen[0]?.messages[0]?.content), '块数组与字符串正文一样被冻结')

  // 新形状：只带附件引用的块也能通过校验，交给适配器前由 loop 解析。
  const attachment = {
    id: 'a'.repeat(64),
    mediaType: 'image/png' as const,
    size: 3,
    sha256: 'a'.repeat(64),
  }
  await ctx.llm.call(chatRequest({
    messages: [{ role: 'user', content: [{ type: 'image', attachment }] }],
  }))
  assert.deepEqual(seen[1]?.messages[0]?.content, [{ type: 'image', attachment }])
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

test('6) provider 中途抛错以 error 终止事件收尾，已收到的事件保留', async () => {
  const ctx = await boot()
  const steps: Step[] = [text('partial'), new Error('socket closed')]
  ctx.llm.register('stub', () => scripted(steps))

  const events = await collect(ctx.llm.stream(chatRequest()))
  assert.deepEqual(events, [
    steps[0],
    { type: 'error', code: 'PROVIDER_ERROR', message: 'provider "stub" failed: socket closed' },
  ])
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

test('8) 缺少终止事件的流被补一条 error 终止事件', async () => {
  const ctx = await boot()
  ctx.llm.register('stub', () => scripted([text('dangling')]))
  assert.deepEqual(await collect(ctx.llm.stream(chatRequest())), [
    { type: 'text-delta', text: 'dangling' },
    { type: 'error', code: 'PROVIDER_ERROR', message: 'provider stream ended without a terminal event' },
  ])

  ctx.llm.register('stub', () => scripted([]))
  assert.deepEqual(await collect(ctx.llm.stream(chatRequest())), [
    { type: 'error', code: 'PROVIDER_ERROR', message: 'provider stream ended without a terminal event' },
  ])

  // call 把合成的终止事件当成 provider 失败，并带上 failure。
  await assert.rejects(ctx.llm.call(chatRequest()), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
    assert.deepEqual((error as LlmError).failure, {
      code: 'PROVIDER_ERROR',
      message: 'provider stream ended without a terminal event',
    })
    return true
  })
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

test('14) mountProvider 挂载目录并返回只摘自己的注销函数；builder 收到 route 与配置', async () => {
  const ctx = await boot()
  const calls: LlmProviderCreateInput[] = []
  const build: LlmProviderBuilder = (input) => {
    calls.push(input)
    return scripted([text('mounted'), done('stop')])
  }
  const off = ctx.llm.mountProvider(stubDescriptor(), build)

  assert.equal(ctx.llm.has(ROUTE), true)
  assert.deepEqual(ctx.llm.listModels('stub').map((model) => model.id), ['stub-1', 'stub-2'])
  assert.equal(ctx.llm.resolveModel(ROUTE)?.label, 'Stub One')

  const info = ctx.llm.listProviders()[0]
  assert.equal(info?.id, 'stub')
  assert.equal(info?.label, 'Stub')
  assert.equal(info?.settingsKey, 'stub')
  assert.equal(info?.defaultBaseURL, 'https://api.stub.test')
  assert.deepEqual(info?.baseURLEnv, ['STUB_BASE_URL'])
  assert.deepEqual(info?.apiKeyEnv, ['STUB_API_KEY'])
  assert.equal(info?.configured, true)
  assert.equal(info?.error, undefined)

  assert.equal((await ctx.llm.call(chatRequest())).text, 'mounted')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]?.route, ROUTE)
  assert.deepEqual(calls[0]?.config, {})
  assert.equal(Object.isFrozen(calls[0]?.config), true)

  const offOther = ctx.llm.register('other', () => scripted([done('stop')]))
  off()
  assert.equal(ctx.llm.has(ROUTE), false)
  assert.equal(ctx.llm.has({ provider: 'other', model: 'x' }), true, '注销只摘自己')
  off()
  assert.equal(ctx.llm.has({ provider: 'other', model: 'x' }), true, '重复注销无副作用')
  offOther()
})

test('15) 模型目录按 id 合并：config 覆盖同 id、追加新 id；configure 替换配置目录', async () => {
  const ctx = await boot()
  ctx.llm.mountProvider(stubDescriptor(), () => scripted([done('stop')]), {
    baseURL: 'https://proxy.stub.test/v1',
    apiKeyEnv: 'STUB_PROXY_KEY',
    models: [
      { id: 'stub-1', label: 'Stub One (proxy)', maxOutputTokens: 512 },
      { id: 'stub-3' },
    ],
  })

  assert.deepEqual(ctx.llm.listModels('stub').map((model) => model.id), [
    'stub-1',
    'stub-2',
    'stub-3',
  ])
  const overridden = ctx.llm.resolveModel(ROUTE)
  assert.equal(overridden?.label, 'Stub One (proxy)')
  assert.equal(overridden?.maxOutputTokens, 512)
  assert.equal(overridden?.contextWindow, undefined, 'config 覆盖整项，不逐字段合并')

  // configure 用新配置替换上一份配置；描述里的目录仍然在。
  const info = ctx.llm.configure('stub', { models: [{ id: 'stub-4' }] })
  assert.equal(info.configured, true)
  assert.deepEqual(info.models.map((model) => model.id), ['stub-1', 'stub-2', 'stub-4'])
  assert.deepEqual(info.models[0], CATALOG[0], '旧配置的覆盖项被移除，回到描述目录')
})

test('16) configure 失败不抛：provider 不可用、其它 provider 不受影响、stream 抛 LLM_PROVIDER_CONFIG', async () => {
  const ctx = await boot()
  ctx.llm.mountProvider(stubDescriptor(), () => scripted([done('stop')]))
  ctx.llm.register('other', () => scripted([text('other-ok'), done('stop')]))

  const info = ctx.llm.configure('stub', { baseURL: 'ftp://proxy.stub.test' })
  assert.equal(info.configured, false)
  assert.match(info.error ?? '', /config\.baseURL/)
  assert.equal(ctx.llm.has(ROUTE), false)
  assert.throws(() => ctx.llm.stream(chatRequest()), llmError('LLM_PROVIDER_CONFIG'))
  await assert.rejects(ctx.llm.call(chatRequest()), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_CONFIG')(error))
    assert.match((error as Error).message, /config\.baseURL/)
    return true
  })

  // 配置失败的 provider 不影响别的 provider。
  const otherRoute: ModelRoute = { provider: 'other', model: 'x' }
  assert.equal((await ctx.llm.call(chatRequest({ route: otherRoute }))).text, 'other-ok')

  // 修好之后恢复可用，error 清空。
  const fixed = ctx.llm.configure('stub', { baseURL: 'https://proxy.stub.test/v1' })
  assert.equal(fixed.configured, true)
  assert.equal(fixed.error, undefined)
  assert.equal(ctx.llm.has(ROUTE), true)
  assert.equal((await ctx.llm.call(chatRequest())).finishReason, 'stop')

  assert.throws(() => ctx.llm.configure('missing', {}), llmError('LLM_NO_PROVIDER'))
})

test('17) descriptor 与 config 的结构校验各自点名出错字段', async () => {
  const ctx = await boot()

  const descriptorCases: Array<[string, LlmProviderDescriptor, RegExp]> = [
    ['空 id', stubDescriptor({ id: '  ' }), /descriptor\.id/],
    ['模型 id 为空', stubDescriptor({ models: [{ id: '' }] }), /descriptor\.models\[0\]\.id/],
    [
      'contextWindow 非正',
      stubDescriptor({ models: [{ id: 'm', contextWindow: 0 }] }),
      /contextWindow/,
    ],
    [
      'maxOutputTokens 非整数',
      stubDescriptor({ models: [{ id: 'm', maxOutputTokens: 1.5 }] }),
      /maxOutputTokens/,
    ],
    [
      '力度 id 重复',
      stubDescriptor({ models: [{ id: 'm', reasoningEfforts: [{ id: 'a' }, { id: 'a' }] }] }),
      /duplicated/,
    ],
    [
      '力度 id 为空白',
      stubDescriptor({ models: [{ id: 'm', reasoningEfforts: [{ id: ' ' }] }] }),
      /reasoningEfforts\[0\]\.id/,
    ],
    [
      '未知输入模态',
      stubDescriptor({ models: [{ id: 'm', inputModalities: ['audio'] as never }] }),
      /inputModalities/,
    ],
    [
      '未知系统提示词策略',
      stubDescriptor({ models: [{ id: 'm', systemPromptUpdate: 'append' as never }] }),
      /systemPromptUpdate/,
    ],
    ['环境变量名不是数组', stubDescriptor({ baseURLEnv: 'STUB' as never }), /baseURLEnv/],
  ]
  for (const [label, descriptor, message] of descriptorCases) {
    assert.throws(
      () => ctx.llm.mountProvider(descriptor, () => scripted([done('stop')])),
      (error: unknown) => {
        assert.ok(llmError('LLM_INVALID_REQUEST')(error), label)
        assert.match((error as Error).message, message, label)
        return true
      },
      label,
    )
  }
  assert.deepEqual(ctx.llm.listProviders(), [], '非法描述不会被挂载')

  ctx.llm.mountProvider(stubDescriptor(), () => scripted([done('stop')]))
  const configCases: Array<[string, LlmProviderConfig, RegExp]> = [
    ['baseURL 协议不对', { baseURL: 'ftp://x' }, /config\.baseURL/],
    ['baseURL 为空白', { baseURL: '   ' }, /config\.baseURL/],
    ['apiKeyEnv 为空白', { apiKeyEnv: ' ' }, /config\.apiKeyEnv/],
    [
      'models 非法',
      { models: [{ id: 'm', maxOutputTokens: -1 }] },
      /config\.models\[0\]\.maxOutputTokens/,
    ],
  ]
  for (const [label, config, message] of configCases) {
    const info = ctx.llm.configure('stub', config)
    assert.equal(info.configured, false, label)
    assert.match(info.error ?? '', message, label)
  }
})

test('18) listModels 汇总去重；未注册 provider 抛错；resolveModel 未命中返回 undefined', async () => {
  const ctx = await boot()
  ctx.llm.mountProvider(
    stubDescriptor({ id: 'alpha', models: [{ id: 'shared', label: 'Alpha' }, { id: 'a-only' }] }),
    () => scripted([done('stop')]),
  )
  ctx.llm.mountProvider(
    stubDescriptor({ id: 'beta', models: [{ id: 'shared', label: 'Beta' }, { id: 'b-only' }] }),
    () => scripted([done('stop')]),
  )

  const all = ctx.llm.listModels()
  assert.deepEqual(all.map((model) => model.id), ['shared', 'a-only', 'b-only'])
  assert.equal(all[0]?.label, 'Alpha', '同 id 保留首次出现的目录项')
  assert.deepEqual(ctx.llm.listModels('beta').map((model) => model.id), ['shared', 'b-only'])
  assert.throws(() => ctx.llm.listModels('missing'), llmError('LLM_NO_PROVIDER'))

  assert.equal(ctx.llm.resolveModel({ provider: 'beta', model: 'shared' })?.label, 'Beta')
  assert.equal(ctx.llm.resolveModel({ provider: 'beta', model: 'a-only' }), undefined)
  assert.equal(ctx.llm.resolveModel({ provider: 'missing', model: 'shared' }), undefined)
})

test('19) prepareCall：未列模型原样、力度校验、maxTokens 物化与超限拒绝', async () => {
  const ctx = await boot()
  ctx.llm.mountProvider(stubDescriptor({ resolveModel: catalogResolver }), () => scripted([done('stop')]))

  // 未列模型：控制参数原样返回，不做模型级校验。
  const unknown = await ctx.llm.prepareCall(
    { provider: 'stub', model: 'not-listed' },
    { reasoningEffort: 'ultra', maxTokens: 999999 },
  )
  assert.deepEqual(unknown, {
    route: { provider: 'stub', model: 'not-listed' },
    reasoningEffort: 'ultra',
    maxTokens: 999999,
  })
  assert.equal(Object.isFrozen(unknown), true)

  // 未给 controls：不猜默认努力度；maxTokens 物化为模型上限。
  const bare = await ctx.llm.prepareCall(ROUTE)
  assert.equal(bare.reasoningEffort, undefined)
  assert.equal(bare.maxTokens, 256)
  assert.equal(bare.model?.id, 'stub-1')
  assert.equal(Object.isFrozen(bare), true)

  // 命中的力度原样保留；不超过上限的 maxTokens 保留调用方的值。
  const tuned = await ctx.llm.prepareCall(ROUTE, { reasoningEffort: 'high', maxTokens: 64 })
  assert.equal(tuned.reasoningEffort, 'high')
  assert.equal(tuned.maxTokens, 64)

  // 未命中的力度：拒绝并列出可用 id。
  await assert.rejects(
    ctx.llm.prepareCall(ROUTE, { reasoningEffort: 'ultra' }),
    (error: unknown) => {
      assert.ok(llmError('LLM_INVALID_CALL_CONFIG')(error))
      assert.match((error as Error).message, /"ultra"/)
      assert.match((error as Error).message, /low, high/)
      return true
    },
  )

  // 超过模型声明的输出上限：拒绝。
  await assert.rejects(
    ctx.llm.prepareCall(ROUTE, { maxTokens: 257 }),
    llmError('LLM_INVALID_CALL_CONFIG'),
  )

  // 控制参数自身非法时先报调用参数错误，即使 provider 未注册。
  await assert.rejects(
    ctx.llm.prepareCall({ provider: 'missing', model: 'm' }, { reasoningEffort: ' ' }),
    llmError('LLM_INVALID_CALL_CONFIG'),
  )
  await assert.rejects(
    ctx.llm.prepareCall(ROUTE, { maxTokens: 0 }),
    llmError('LLM_INVALID_CALL_CONFIG'),
  )
  await assert.rejects(
    ctx.llm.prepareCall(ROUTE, { maxTokens: 2.5 }),
    llmError('LLM_INVALID_CALL_CONFIG'),
  )
})

test('20) mountProvider 的初始配置非法时不抛，provider 记为不可用', async () => {
  const ctx = await boot()
  const off = ctx.llm.mountProvider(stubDescriptor(), () => scripted([done('stop')]), {
    baseURL: 'not-a-url',
  })

  assert.equal(ctx.llm.has(ROUTE), false)
  const info = ctx.llm.listProviders()[0]
  assert.equal(info?.configured, false)
  assert.match(info?.error ?? '', /config\.baseURL/)
  assert.throws(() => ctx.llm.stream(chatRequest()), llmError('LLM_PROVIDER_CONFIG'))
  assert.equal(ctx.llm.listModels('stub').length, CATALOG.length, '目录仍可读')

  off()
  assert.deepEqual(ctx.llm.listProviders(), [])
})

test('21) reasoningEffort 校验非空并随请求原样透传给 provider', async () => {
  const ctx = await boot()
  const seen: ChatRequest[] = []
  ctx.llm.register('stub', () => scripted([done('stop')], (request) => seen.push(request)))

  assert.throws(
    () => ctx.llm.stream(chatRequest({ reasoningEffort: '' })),
    llmError('LLM_INVALID_REQUEST'),
  )
  assert.throws(
    () => ctx.llm.stream(chatRequest({ reasoningEffort: '   ' })),
    llmError('LLM_INVALID_REQUEST'),
  )

  await ctx.llm.call(chatRequest({ reasoningEffort: 'high' }))
  assert.equal(seen[0]?.reasoningEffort, 'high')
  assert.equal(Object.isFrozen(seen[0]), true)
})

test('22) 终止事件唯一：多终止只透传第一条，终止之后的事件被丢弃', async () => {
  const ctx = await boot()
  ctx.llm.register('stub', () => scripted([
    text('a'),
    done('stop'),
    text('after-done'),
    { type: 'error', code: 'AUTH', message: 'late failure' },
    { type: 'aborted', code: 'ABORTED', message: 'late abort' },
  ]))
  assert.deepEqual(await collect(ctx.llm.stream(chatRequest())), [text('a'), done('stop')])

  // provider 先发 error 再发 done：只保留 error。
  ctx.llm.register('stub', () => scripted([
    { type: 'error', code: 'RATE_LIMIT', message: 'slow down' },
    done('stop'),
  ]))
  assert.deepEqual(await collect(ctx.llm.stream(chatRequest())), [
    { type: 'error', code: 'RATE_LIMIT', message: 'slow down' },
  ])
})

test('23) 失败分类：LlmProviderError 的码保留，其它错误归为 PROVIDER_ERROR，取消落成 aborted', async () => {
  const ctx = await boot()
  const cases: Array<[string, Step[], StreamEvent]> = [
    [
      '缺凭证',
      [new LlmProviderError('MISSING_CREDENTIAL', 'no key')],
      { type: 'error', code: 'MISSING_CREDENTIAL', message: 'no key' },
    ],
    [
      '鉴权',
      [new LlmProviderError('AUTH', 'bad key')],
      { type: 'error', code: 'AUTH', message: 'bad key' },
    ],
    [
      '限流',
      [new LlmProviderError('RATE_LIMIT', 'slow down')],
      { type: 'error', code: 'RATE_LIMIT', message: 'slow down' },
    ],
    [
      '上下文超限',
      [new LlmProviderError('CONTEXT_WINDOW', 'too long')],
      { type: 'error', code: 'CONTEXT_WINDOW', message: 'too long' },
    ],
    [
      '请求非法',
      [new LlmProviderError('INVALID_REQUEST', 'bad body')],
      { type: 'error', code: 'INVALID_REQUEST', message: 'bad body' },
    ],
    [
      '端点错误',
      [new LlmProviderError('PROVIDER_ERROR', 'boom')],
      { type: 'error', code: 'PROVIDER_ERROR', message: 'boom' },
    ],
    [
      '未分类错误',
      [new Error('socket closed')],
      { type: 'error', code: 'PROVIDER_ERROR', message: 'provider "stub" failed: socket closed' },
    ],
  ]
  for (const [label, steps, expected] of cases) {
    ctx.llm.register('stub', () => scripted(steps))
    assert.deepEqual(await collect(ctx.llm.stream(chatRequest())), [expected], label)
  }

  // AbortError 的名字命中取消，即使调用方没有 abort 信号。
  const abortError = new Error('the operation was aborted')
  abortError.name = 'AbortError'
  ctx.llm.register('stub', () => scripted([abortError]))
  const aborted = await collect(ctx.llm.stream(chatRequest()))
  assert.equal(aborted.at(-1)?.type, 'aborted')
  assert.equal((aborted.at(-1) as { code?: string }).code, 'ABORTED')

  // 信号已中止时，普通错误也落成 aborted。
  const controller = new AbortController()
  controller.abort()
  ctx.llm.register('stub', () => scripted([text('x'), new Error('socket closed')]))
  const events = await collect(ctx.llm.stream(chatRequest(), { signal: controller.signal }))
  assert.equal(events.at(-1)?.type, 'aborted')
  assert.match((events.at(-1) as { message: string }).message, /socket closed/)
})

test('24) call 遇到 error/aborted 终止事件抛 LLM_PROVIDER_FAILED 并带 failure', async () => {
  const ctx = await boot()
  ctx.llm.register('stub', () => scripted([
    text('partial'),
    { type: 'error', code: 'CONTEXT_WINDOW', message: 'too long' },
  ]))
  await assert.rejects(ctx.llm.call(chatRequest()), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
    assert.deepEqual((error as LlmError).failure, { code: 'CONTEXT_WINDOW', message: 'too long' })
    assert.match((error as Error).message, /too long/)
    return true
  })

  ctx.llm.register('stub', () => scripted([
    { type: 'aborted', code: 'ABORTED', message: 'user cancelled' },
  ]))
  await assert.rejects(ctx.llm.call(chatRequest()), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
    assert.deepEqual((error as LlmError).failure, { code: 'ABORTED', message: 'user cancelled' })
    return true
  })
})

test('25) discoverModels：未注册、无探测、成功结果与失败分类', async () => {
  const ctx = await boot()
  ctx.llm.register('plain', () => scripted([done('stop')]))
  await assert.rejects(ctx.llm.discoverModels('plain'), llmError('LLM_DISCOVERY_UNSUPPORTED'))
  await assert.rejects(ctx.llm.discoverModels('missing'), llmError('LLM_NO_PROVIDER'))

  const inputs: Array<{ route: { provider: string }; config: LlmProviderConfig }> = []
  ctx.llm.mountProvider(
    stubDescriptor({
      id: 'probe',
      models: [],
      probeModels: async (input) => {
        inputs.push(input)
        return [{ id: 'live-1', label: 'Live One' }, { id: 'live-2' }]
      },
    }),
    () => scripted([done('stop')]),
  )
  const discovered = await ctx.llm.discoverModels('probe')
  assert.deepEqual(discovered.map((model) => model.id), ['live-1', 'live-2'])
  assert.equal(discovered[0]?.label, 'Live One')
  assert.equal(Object.isFrozen(discovered), true)
  assert.equal(inputs[0]?.route.provider, 'probe')
  assert.deepEqual(inputs[0]?.config, {})
  assert.equal(Object.isFrozen(inputs[0]?.config), true)

  // 探测抛 LlmProviderError：分类码进 failure。
  ctx.llm.mountProvider(
    stubDescriptor({
      id: 'bad',
      probeModels: async () => {
        throw new LlmProviderError('AUTH', 'bad key')
      },
    }),
    () => scripted([done('stop')]),
  )
  await assert.rejects(ctx.llm.discoverModels('bad'), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
    assert.deepEqual((error as LlmError).failure, { code: 'AUTH', message: 'bad key' })
    return true
  })

  // 探测返回非法结构：同样按 provider 失败处理，不做部分采纳。
  ctx.llm.mountProvider(
    stubDescriptor({ id: 'junk', probeModels: async () => [{ id: '' }] }),
    () => scripted([done('stop')]),
  )
  await assert.rejects(ctx.llm.discoverModels('junk'), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
    assert.match((error as Error).message, /invalid model catalog/)
    return true
  })

  // 配置被判失败时不探测。
  ctx.llm.mountProvider(
    stubDescriptor({ id: 'broken', probeModels: async () => [] }),
    () => scripted([done('stop')]),
    { baseURL: 'nope' },
  )
  await assert.rejects(ctx.llm.discoverModels('broken'), llmError('LLM_PROVIDER_CONFIG'))

  // 描述里的 probeModels 必须是函数。
  assert.throws(
    () => ctx.llm.mountProvider(
      stubDescriptor({ id: 'bad-probe', probeModels: 'nope' as never }),
      () => scripted([done('stop')]),
    ),
    (error: unknown) => {
      assert.ok(llmError('LLM_INVALID_REQUEST')(error))
      assert.match((error as Error).message, /probeModels/)
      return true
    },
  )
})

test('26) prepareCall 按「显式 > 模型上限 > provider 默认」合并 maxTokens，temperature 走 provider 默认', async () => {
  const ctx = await boot()
  ctx.llm.mountProvider(stubDescriptor({ resolveModel: catalogResolver }), () => scripted([done('stop')]), {
    reasoningEffort: 'low',
    maxTokens: 64,
    temperature: 0.3,
  })

  // 没有显式 controls：力度与温度来自 provider 默认值；maxTokens 先用模型上限（256）。
  const defaults = await ctx.llm.prepareCall(ROUTE)
  assert.equal(defaults.reasoningEffort, 'low')
  assert.equal(defaults.maxTokens, 256)
  assert.equal(defaults.temperature, 0.3)

  // 显式 controls 逐字段覆盖 provider 默认值与模型上限。
  const explicit = await ctx.llm.prepareCall(ROUTE, {
    reasoningEffort: 'high',
    maxTokens: 32,
    temperature: 0,
  })
  assert.equal(explicit.reasoningEffort, 'high')
  assert.equal(explicit.maxTokens, 32)
  assert.equal(explicit.temperature, 0)

  // 模型有上限时 provider 默认的 maxTokens 不参与合并，也不因超过上限报错。
  ctx.llm.configure('stub', { maxTokens: 257 })
  assert.equal((await ctx.llm.prepareCall(ROUTE)).maxTokens, 256)

  // 模型不在目录里时没有上限可用，provider 默认的 maxTokens 原样透出。
  assert.equal((await ctx.llm.prepareCall({ provider: 'stub', model: 'not-listed' })).maxTokens, 257)

  // 没有 provider 默认值时仍按模型元数据物化 maxTokens；力度与温度不猜。
  const bare = await boot()
  bare.llm.mountProvider(stubDescriptor({ resolveModel: catalogResolver }), () => scripted([done('stop')]))
  const materialized = await bare.llm.prepareCall(ROUTE)
  assert.equal(materialized.reasoningEffort, undefined)
  assert.equal(materialized.maxTokens, 256)
  assert.equal(materialized.temperature, undefined)

  // temperature 自身也要过 [0,2] 校验。
  await assert.rejects(
    ctx.llm.prepareCall(ROUTE, { temperature: 2.5 }),
    llmError('LLM_INVALID_CALL_CONFIG'),
  )
  await assert.rejects(
    ctx.llm.prepareCall(ROUTE, { temperature: Number.NaN }),
    llmError('LLM_INVALID_CALL_CONFIG'),
  )

  // provider 默认的 reasoningEffort 仍要过模型级校验。
  ctx.llm.configure('stub', { reasoningEffort: 'ultra' })
  await assert.rejects(ctx.llm.prepareCall(ROUTE), llmError('LLM_INVALID_CALL_CONFIG'))

  // 非法配置默认值让 provider 不可用，错误点名字段。
  const rejected = ctx.llm.configure('stub', { temperature: 2.5 })
  assert.equal(rejected.configured, false)
  assert.match(rejected.error ?? '', /config\.temperature/)
})

test('27) prepareCall 异步返回；stop 只来自显式 controls 并被复制冻结', async () => {
  const ctx = await boot()
  ctx.llm.mountProvider(stubDescriptor(), () => scripted([done('stop')]), { temperature: 0.2 })

  // 签名是异步的：返回 Promise，await 后得到与原来同形的冻结对象。
  const pending = ctx.llm.prepareCall(ROUTE)
  assert.equal(pending instanceof Promise, true)
  const prepared = await pending
  assert.equal(prepared.stop, undefined)
  assert.equal(Object.isFrozen(prepared), true)

  // stop 不在 provider 配置默认值里，只能由显式 controls 给出；数组复制并冻结。
  const stops = ['END', '\n\nUser:']
  const withStop = await ctx.llm.prepareCall(ROUTE, { stop: stops })
  assert.deepEqual(withStop.stop, ['END', '\n\nUser:'])
  assert.equal(Object.isFrozen(withStop.stop), true)
  stops.push('late')
  assert.deepEqual(withStop.stop, ['END', '\n\nUser:'], '返回值与调用方数组不共享引用')

  // 未列入目录的模型同样保留 stop。
  const unknown = await ctx.llm.prepareCall(
    { provider: 'stub', model: 'not-listed' },
    { stop: ['x'] },
  )
  assert.deepEqual(unknown.stop, ['x'])

  // 非法 stop 与控制参数同口径拒绝。
  for (const stop of [[], [''], ['  '], 'x']) {
    await assert.rejects(
      ctx.llm.prepareCall(ROUTE, { stop } as never),
      llmError('LLM_INVALID_CALL_CONFIG'),
    )
  }
})

test('28) prepareCall 向适配器现场取能力：await 钩子、用于校验；未命中/无钩子按未列出处理', async () => {
  const ctx = await boot()
  const calls: LlmModelResolveInput[] = []
  ctx.llm.mountProvider(
    stubDescriptor({
      // 展示目录与钩子故意给出不同的上限与力度：校验只能来自钩子。
      models: [{ id: 'listed-only', maxOutputTokens: 4096, reasoningEfforts: [{ id: 'ultra' }] }],
      resolveModel: async (input) => {
        calls.push(input)
        // 先让出一次微任务：不 await 的调用拿不到这个返回值。
        await Promise.resolve()
        return input.model === 'probe-1'
          ? { id: 'probe-1', maxOutputTokens: 128, reasoningEfforts: [{ id: 'low' }, { id: 'high' }] }
          : undefined
      },
    }),
    () => scripted([done('stop')]),
  )

  // 钩子被 await：maxTokens 物化为钩子声明的 128，而不是展示目录的 4096。
  const bare = await ctx.llm.prepareCall({ provider: 'stub', model: 'probe-1' })
  assert.equal(bare.maxTokens, 128)
  assert.equal(bare.model?.id, 'probe-1')
  assert.deepEqual(calls.map((call) => call.model), ['probe-1'])
  assert.equal(Object.isFrozen(bare.model), true)

  // 命中的力度保留；超过钩子上限的显式值拒绝。
  const tuned = await ctx.llm.prepareCall(
    { provider: 'stub', model: 'probe-1' },
    { reasoningEffort: 'low', maxTokens: 64 },
  )
  assert.equal(tuned.reasoningEffort, 'low')
  assert.equal(tuned.maxTokens, 64)
  await assert.rejects(
    ctx.llm.prepareCall({ provider: 'stub', model: 'probe-1' }, { reasoningEffort: 'ultra' }),
    (error: unknown) => {
      assert.ok(llmError('LLM_INVALID_CALL_CONFIG')(error))
      assert.match((error as Error).message, /low, high/)
      return true
    },
  )
  await assert.rejects(
    ctx.llm.prepareCall({ provider: 'stub', model: 'probe-1' }, { maxTokens: 129 }),
    llmError('LLM_INVALID_CALL_CONFIG'),
  )

  // 钩子返回 undefined：即使展示目录列了同 id 的 4096 上限，也按未列出处理。
  const unlisted = await ctx.llm.prepareCall(
    { provider: 'stub', model: 'listed-only' },
    { reasoningEffort: 'nothing', maxTokens: 999_999 },
  )
  assert.equal(unlisted.model, undefined)
  assert.deepEqual(unlisted, {
    route: { provider: 'stub', model: 'listed-only' },
    reasoningEffort: 'nothing',
    maxTokens: 999_999,
  })

  // 钩子收到当前生效的配置，能读到调用方后来补的模型覆盖。
  ctx.llm.configure('stub', { maxTokens: 77 })
  await ctx.llm.prepareCall({ provider: 'stub', model: 'probe-1' })
  assert.equal(calls.at(-1)?.config.maxTokens, 77)

  // register 路径没有能力钩子：不读任何静态目录，controls 原样、provider 默认值仍生效。
  const plain = await boot()
  plain.llm.register('stub', () => scripted([done('stop')]))
  plain.llm.configure('stub', { maxTokens: 55, reasoningEffort: 'high' })
  const defaults = await plain.llm.prepareCall({ provider: 'stub', model: 'stub-1' })
  assert.equal(defaults.reasoningEffort, 'high')
  assert.equal(defaults.maxTokens, 55)
  assert.equal(defaults.model, undefined)
})

test('29) 能力钩子抛错或返回非法结构按 provider 失败拒绝，不退化成未列出', async () => {
  const ctx = await boot()
  ctx.llm.mountProvider(
    stubDescriptor({
      resolveModel: async () => {
        throw new LlmProviderError('AUTH', 'bad key')
      },
    }),
    () => scripted([done('stop')]),
  )
  await assert.rejects(ctx.llm.prepareCall(ROUTE), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
    assert.deepEqual((error as LlmError).failure, { code: 'AUTH', message: 'bad key' })
    return true
  })

  // 返回结构过不了目录规则：整份拒绝，不做部分采纳。
  ctx.llm.mountProvider(
    stubDescriptor({
      id: 'junk',
      resolveModel: async () => ({ id: 'stub-1', maxOutputTokens: -1 }),
    }),
    () => scripted([done('stop')]),
  )
  await assert.rejects(
    ctx.llm.prepareCall({ provider: 'junk', model: 'stub-1' }),
    (error: unknown) => {
      assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
      assert.match((error as Error).message, /invalid model capability/)
      return true
    },
  )

  // 返回了别的模型 id：能力不能张冠李戴。
  ctx.llm.mountProvider(
    stubDescriptor({
      id: 'mismatch',
      resolveModel: async () => ({ id: 'other' }),
    }),
    () => scripted([done('stop')]),
  )
  await assert.rejects(
    ctx.llm.prepareCall({ provider: 'mismatch', model: 'stub-1' }),
    (error: unknown) => {
      assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
      assert.match((error as Error).message, /"other"/)
      return true
    },
  )

  // 描述里的 resolveModel 必须是函数。
  assert.throws(
    () => ctx.llm.mountProvider(
      stubDescriptor({ id: 'bad-resolver', resolveModel: 'nope' as never }),
      () => scripted([done('stop')]),
    ),
    (error: unknown) => {
      assert.ok(llmError('LLM_INVALID_REQUEST')(error))
      assert.match((error as Error).message, /resolveModel/)
      return true
    },
  )
})

test('30) prepareCall 传递取消信号：钩子收到 signal，已取消直接抛 AbortError', async () => {
  const ctx = await boot()
  let received: AbortSignal | undefined
  ctx.llm.mountProvider(
    stubDescriptor({
      resolveModel: async (input) => {
        received = input.signal
        return { id: 'stub-1', maxOutputTokens: 256 }
      },
    }),
    () => scripted([done('stop')]),
  )
  const controller = new AbortController()
  const prepared = await ctx.llm.prepareCall(ROUTE, undefined, controller.signal)
  assert.equal(prepared.maxTokens, 256)
  assert.equal(received, controller.signal)

  // 已取消的信号：连钩子都不调，直接 AbortError。
  let called = 0
  ctx.llm.mountProvider(
    stubDescriptor({
      resolveModel: async () => {
        called += 1
        return { id: 'stub-1' }
      },
    }),
    () => scripted([done('stop')]),
  )
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    () => ctx.llm.prepareCall(ROUTE, undefined, aborted.signal),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  )
  assert.equal(called, 0)
})
