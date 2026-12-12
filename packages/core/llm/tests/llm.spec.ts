/**
 * llm 包的契约测试：注册与注销、重复注册覆盖、请求校验、事件透传、
 * provider 失败归一、回复聚合、请求冻结、注册随 fiber 销毁，以及
 * 按描述挂载 provider、配置诊断、端点发现缓存与调用参数组装。
 *
 * provider 一律是脚本化的：测试用例决定吐出哪些事件、在哪一步抛错，
 * 不涉及任何真实网络。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import LlmRegistry from '../src/index.ts'
import {
  LlmError,
  LlmProviderError,
  assistantMessage,
  systemMessage,
  toolResultMessage,
  userMessage,
} from '../src/index.ts'
import type {
  ChatRequest,
  FinishReason,
  LlmAttemptReport,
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
  ResolvedChatRequest,
  StreamEvent,
  ToolSchema,
} from '../src/index.ts'

const ROUTE: ModelRoute = { provider: 'stub', model: 'stub-1' }

/** 测试用的发现结果：stub-1 声明力度与输出上限，stub-2 只声明 id。 */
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
    ...patch,
  }
}

/**
 * 按 CATALOG 回答的能力钩子，模拟适配器现场解析模型。
 * @param input - 要解析的模型名。
 * @returns 命中的模型能力；未命中时为 undefined。
 */
async function catalogResolver(input: LlmModelResolveInput): Promise<LlmModelInfo | undefined> {
  return CATALOG.find((model) => model.id === input.model)
}

/**
 * 拼一个返回固定目录的探测函数。
 * @param models - 每次探测返回的模型列表。
 * @returns 端点探测函数。
 */
function probeOf(models: readonly LlmModelInfo[]) {
  return async (): Promise<readonly LlmModelInfo[]> => models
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

/**
 * 假时钟注册表：`now()` 由测试推进，`wait()` 记录等待并立即推进时间。
 *
 * 用它验证退避与每分钟窗口，不产生真实等待。
 */
class ClockedRegistry extends LlmRegistry {
  /** 当前假时间（毫秒）。 */
  time = 0
  /** 每次等待的毫秒数，按顺序。 */
  readonly waits: number[] = []

  protected override now(): number {
    return this.time
  }

  protected override async wait(ms: number, signal?: AbortSignal): Promise<void> {
    this.waits.push(ms)
    if (signalAborted(signal)) throw abortLikeError()
    this.time += ms
    await Promise.resolve()
    if (signalAborted(signal)) throw abortLikeError()
  }
}

/** 判断信号是否已中止；包一层函数避免控制流把 `aborted` 窄化成 false。 */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** 构造一个名字为 AbortError 的错误，供假等待模拟取消。 */
function abortLikeError(): Error {
  const error = new Error('call cancelled')
  error.name = 'AbortError'
  return error
}

/** 等待两个 0ms 定时器，让排队的 attempt 有机会推进。 */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

/** 在全新 context 上启动假时钟注册表；`ctx.llm` 是 `ClockedRegistry`。 */
async function bootClocked(): Promise<Context & { llm: ClockedRegistry }> {
  const ctx = new Context()
  await ctx.use(ClockedRegistry)
  return ctx as Context & { llm: ClockedRegistry }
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
      'inline image block is not a public input',
      chatRequest({
        messages: [{ role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }] as never }],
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

test('4b) 附件图片块通过校验，块数组原样（深拷贝后冻结）交给 provider', async () => {
  const ctx = await boot()
  const seen: ChatRequest[] = []
  ctx.llm.register('stub', () => scripted([done('stop')], (request) => seen.push(request)))

  const blocks = [
    { type: 'text' as const, text: '看图' },
    {
      type: 'image' as const,
      attachment: { id: 'img-1', mediaType: 'image/png' as const, size: 4, sha256: 'a'.repeat(64) },
    },
  ]
  await ctx.llm.call(chatRequest({ messages: [{ role: 'user', content: blocks }] }))

  assert.deepEqual(seen[0]?.messages[0]?.content, blocks)
  assert.ok(Object.isFrozen(seen[0]?.messages[0]?.content), '块数组与字符串正文一样被冻结')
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

test('11) 未注册 provider 时 stream 同步抛错、call 拒绝；工厂抛错以 error 终止事件收尾', async () => {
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
  // 构建失败同样是 provider 失败：stream 以终止事件收尾，不抛给调用方。
  assert.deepEqual(await collect(ctx.llm.stream(chatRequest())), [
    { type: 'error', code: 'PROVIDER_ERROR', message: 'provider "stub" failed: no credentials' },
  ])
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

test('14) mountProvider 挂载时目录为空，refreshModels 后可见；builder 收到 route 与配置', async () => {
  const ctx = await boot()
  const calls: LlmProviderCreateInput[] = []
  const build: LlmProviderBuilder = (input) => {
    calls.push(input)
    return scripted([text('mounted'), done('stop')])
  }
  const off = ctx.llm.mountProvider(stubDescriptor({ probeModels: probeOf(CATALOG) }), build)

  assert.equal(ctx.llm.has(ROUTE), true)
  assert.deepEqual(ctx.llm.listModels('stub'), [], '挂载本身不填目录')
  assert.equal(ctx.llm.resolveModel(ROUTE), undefined, '未刷新前模型查不到')

  const info = ctx.llm.listProviders()[0]
  assert.equal(info?.id, 'stub')
  assert.equal(info?.label, 'Stub')
  assert.equal(info?.settingsKey, 'stub')
  assert.equal(info?.defaultBaseURL, 'https://api.stub.test')
  assert.deepEqual(info?.baseURLEnv, ['STUB_BASE_URL'])
  assert.deepEqual(info?.apiKeyEnv, ['STUB_API_KEY'])
  assert.deepEqual(info?.models, [], '视图里的目录也是缓存')
  assert.equal(info?.catalogError, undefined)
  assert.equal(info?.configured, true)
  assert.equal(info?.error, undefined)

  const discovered = await ctx.llm.refreshModels('stub')
  assert.deepEqual(discovered.map((model) => model.id), ['stub-1', 'stub-2'])
  assert.deepEqual(ctx.llm.listModels('stub').map((model) => model.id), ['stub-1', 'stub-2'])
  assert.deepEqual(ctx.llm.listProviders()[0]?.models.map((model) => model.id), ['stub-1', 'stub-2'])
  assert.equal(ctx.llm.resolveModel(ROUTE)?.label, 'Stub One')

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

test('15) 目录只有 refreshModels 一个来源：configure 清空缓存，探测失败保留旧列表并写 catalogError', async () => {
  const ctx = await boot()
  const seen: LlmProviderConfig[] = []
  let fail = false
  ctx.llm.mountProvider(
    stubDescriptor({
      probeModels: async (input) => {
        seen.push(input.config)
        if (fail) throw new LlmProviderError('RATE_LIMIT', 'slow down')
        return input.config.baseURL === 'https://proxy.stub.test/v1'
          ? [{ id: 'proxy-1', label: 'Proxy One' }]
          : CATALOG
      },
    }),
    () => scripted([done('stop')]),
    { baseURL: 'https://proxy.stub.test/v1', apiKeyEnv: 'STUB_PROXY_KEY' },
  )

  // 挂载不填目录；探测拿到当前生效的完整配置。
  assert.deepEqual(ctx.llm.listProviders()[0]?.models, [])
  await ctx.llm.refreshModels('stub')
  assert.deepEqual(seen[0], { baseURL: 'https://proxy.stub.test/v1', apiKeyEnv: 'STUB_PROXY_KEY' })
  assert.equal(Object.isFrozen(seen[0]), true)
  assert.deepEqual(ctx.llm.listModels('stub').map((model) => model.id), ['proxy-1'])

  // 探测失败：保留上一次成功的列表，把原因写进 catalogError。
  fail = true
  await assert.rejects(ctx.llm.refreshModels('stub'), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
    assert.deepEqual((error as LlmError).failure, { code: 'RATE_LIMIT', message: 'slow down' })
    return true
  })
  assert.deepEqual(ctx.llm.listModels('stub').map((model) => model.id), ['proxy-1'], '失败不改写目录')
  assert.match(ctx.llm.listProviders()[0]?.catalogError ?? '', /slow down/)
  assert.equal(ctx.llm.resolveModel({ provider: 'stub', model: 'proxy-1' })?.label, 'Proxy One')

  // configure 清空缓存与 catalogError：端点可能已经变了。
  const info = ctx.llm.configure('stub', { baseURL: 'https://other.stub.test/v1' })
  assert.equal(info.configured, true)
  assert.deepEqual(info.models, [])
  assert.equal(info.catalogError, undefined)
  assert.equal(ctx.llm.resolveModel(ROUTE), undefined)

  // 换端点后重新探测：新列表替换缓存，catalogError 清掉。
  fail = false
  const discovered = await ctx.llm.refreshModels('stub')
  assert.deepEqual(discovered.map((model) => model.id), ['stub-1', 'stub-2'])
  assert.equal(Object.isFrozen(discovered), true)
  assert.deepEqual(ctx.llm.listModels('stub').map((model) => model.id), ['stub-1', 'stub-2'])
  assert.equal(ctx.llm.listProviders()[0]?.catalogError, undefined)
  assert.equal(ctx.llm.resolveModel(ROUTE)?.label, 'Stub One')
  assert.equal(Object.isFrozen(ctx.llm.listModels('stub')), true)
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
    ['label 为空白', stubDescriptor({ label: ' ' }), /descriptor\.label/],
    ['环境变量名不是数组', stubDescriptor({ baseURLEnv: 'STUB' as never }), /baseURLEnv/],
    ['环境变量名是空白', stubDescriptor({ apiKeyEnv: ['  '] }), /apiKeyEnv/],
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
    ['maxTokens 非正', { maxTokens: 0 }, /config\.maxTokens/],
    ['temperature 越界', { temperature: 2.5 }, /config\.temperature/],
  ]
  for (const [label, config, message] of configCases) {
    const info = ctx.llm.configure('stub', config)
    assert.equal(info.configured, false, label)
    assert.match(info.error ?? '', message, label)
  }
})

test('18) listModels 汇总发现缓存并去重；未注册 provider 抛错；resolveModel 只读缓存', async () => {
  const ctx = await boot()
  ctx.llm.mountProvider(
    stubDescriptor({ id: 'alpha', probeModels: probeOf([{ id: 'shared', label: 'Alpha' }, { id: 'a-only' }]) }),
    () => scripted([done('stop')]),
  )
  ctx.llm.mountProvider(
    stubDescriptor({ id: 'beta', probeModels: probeOf([{ id: 'shared', label: 'Beta' }, { id: 'b-only' }]) }),
    () => scripted([done('stop')]),
  )

  assert.deepEqual(ctx.llm.listModels(), [], '没刷新过的 provider 不贡献目录')
  await ctx.llm.refreshModels('alpha')
  assert.deepEqual(ctx.llm.listModels().map((model) => model.id), ['shared', 'a-only'])
  await ctx.llm.refreshModels('beta')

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
  assert.deepEqual(ctx.llm.listModels('stub'), [], '配置失败时目录为空')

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

  // 信号在 provider 运行中中止：普通错误也落成 aborted，且消息保留原始说明。
  const controller = new AbortController()
  ctx.llm.register('stub', () => scripted(
    [text('x'), new Error('socket closed')],
    () => controller.abort(),
  ))
  const events = await collect(ctx.llm.stream(chatRequest(), { signal: controller.signal }))
  assert.equal(events.at(-1)?.type, 'aborted')
  assert.match((events.at(-1) as { message: string }).message, /socket closed/)

  // 调用开始前信号已中止：不发起任何 provider 调用，直接以 aborted 收尾。
  const preAborted = new AbortController()
  preAborted.abort()
  let called = 0
  ctx.llm.register('stub', () => {
    called += 1
    return scripted([done('stop')])
  })
  const early = await collect(ctx.llm.stream(chatRequest(), { signal: preAborted.signal }))
  assert.deepEqual(early, [{
    type: 'aborted',
    code: 'ABORTED',
    message: 'provider "stub" aborted: call cancelled',
  }])
  assert.equal(called, 0)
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

test('25) refreshModels：未注册、无探测、成功写缓存、失败分类与取消', async () => {
  const ctx = await boot()
  ctx.llm.register('plain', () => scripted([done('stop')]))
  await assert.rejects(ctx.llm.refreshModels('plain'), llmError('LLM_DISCOVERY_UNSUPPORTED'))
  await assert.rejects(ctx.llm.refreshModels('missing'), llmError('LLM_NO_PROVIDER'))

  const inputs: Array<{ route: { provider: string }; config: LlmProviderConfig }> = []
  ctx.llm.mountProvider(
    stubDescriptor({
      id: 'probe',
      probeModels: async (input) => {
        inputs.push(input)
        return [{ id: 'live-1', label: 'Live One' }, { id: 'live-2' }]
      },
    }),
    () => scripted([done('stop')]),
  )
  const discovered = await ctx.llm.refreshModels('probe')
  assert.deepEqual(discovered.map((model) => model.id), ['live-1', 'live-2'])
  assert.equal(discovered[0]?.label, 'Live One')
  assert.equal(Object.isFrozen(discovered), true)
  assert.equal(inputs[0]?.route.provider, 'probe')
  assert.deepEqual(inputs[0]?.config, {})
  assert.equal(Object.isFrozen(inputs[0]?.config), true)
  // 成功刷新把结果写进缓存：目录视图与查询都看得到。
  assert.deepEqual(ctx.llm.listModels('probe').map((model) => model.id), ['live-1', 'live-2'])
  assert.equal(ctx.llm.resolveModel({ provider: 'probe', model: 'live-1' })?.label, 'Live One')
  assert.equal(ctx.llm.listProviders()[0]?.catalogError, undefined)

  // 探测抛 LlmProviderError：分类码进 failure，缓存保持空。
  ctx.llm.mountProvider(
    stubDescriptor({
      id: 'bad',
      probeModels: async () => {
        throw new LlmProviderError('AUTH', 'bad key')
      },
    }),
    () => scripted([done('stop')]),
  )
  await assert.rejects(ctx.llm.refreshModels('bad'), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
    assert.deepEqual((error as LlmError).failure, { code: 'AUTH', message: 'bad key' })
    return true
  })
  assert.deepEqual(ctx.llm.listModels('bad'), [])
  assert.match(
    ctx.llm.listProviders().find((provider) => provider.id === 'bad')?.catalogError ?? '',
    /bad key/,
  )

  // 探测返回非法结构：同样按 provider 失败处理，不做部分采纳。
  ctx.llm.mountProvider(
    stubDescriptor({ id: 'junk', probeModels: async () => [{ id: '' }] }),
    () => scripted([done('stop')]),
  )
  await assert.rejects(ctx.llm.refreshModels('junk'), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
    assert.match((error as Error).message, /invalid model catalog/)
    return true
  })
  assert.deepEqual(ctx.llm.listModels('junk'), [])

  // 配置被判失败时不探测。
  ctx.llm.mountProvider(
    stubDescriptor({ id: 'broken', probeModels: async () => [] }),
    () => scripted([done('stop')]),
    { baseURL: 'nope' },
  )
  await assert.rejects(ctx.llm.refreshModels('broken'), llmError('LLM_PROVIDER_CONFIG'))
  assert.deepEqual(ctx.llm.listModels('broken'), [])

  // 已取消的信号：不调探测，直接 AbortError。
  let probed = 0
  ctx.llm.mountProvider(
    stubDescriptor({
      id: 'cancelled',
      probeModels: async () => {
        probed += 1
        return []
      },
    }),
    () => scripted([done('stop')]),
  )
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    ctx.llm.refreshModels('cancelled', { signal: aborted.signal }),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  )
  assert.equal(probed, 0)
  assert.equal(ctx.llm.listProviders().find((provider) => provider.id === 'cancelled')?.catalogError, undefined)

  // 探测过程中被取消：缓存的旧列表与 catalogError 都不因这次取消改写。
  let release: (() => void) | undefined
  ctx.llm.mountProvider(
    stubDescriptor({
      id: 'slow',
      probeModels: () => new Promise<readonly LlmModelInfo[]>((_resolve, reject) => {
        release = () => reject(new Error('cancelled mid-flight'))
      }),
    }),
    () => scripted([done('stop')]),
  )
  const slow = new AbortController()
  const pending = ctx.llm.refreshModels('slow', { signal: slow.signal })
  slow.abort()
  release?.()
  await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === 'AbortError')
  assert.equal(ctx.llm.listProviders().find((provider) => provider.id === 'slow')?.catalogError, undefined)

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

  // 目录里有没有这个模型与调用面无关：能力只来自钩子。
  assert.deepEqual(ctx.llm.listModels('stub'), [], '目录未刷新，调用面照样能解析能力')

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

  // 钩子返回 undefined：模型按「未列出」处理，controls 原样返回。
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

  // 钩子收到当前生效的配置。
  ctx.llm.configure('stub', { maxTokens: 77 })
  await ctx.llm.prepareCall({ provider: 'stub', model: 'probe-1' })
  assert.equal(calls.at(-1)?.config.maxTokens, 77)

  // register 路径没有能力钩子：不读任何缓存，controls 原样、provider 默认值仍生效。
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

test('31) 重试只针对 RATE_LIMIT 与 PROVIDER_ERROR；不可重试失败不重试', async () => {
  const ctx = await bootClocked()
  const reports: LlmAttemptReport[] = []
  let calls = 0
  ctx.llm.register('stub', () => {
    calls += 1
    if (calls === 1) return scripted([new LlmProviderError('RATE_LIMIT', 'slow down')])
    if (calls === 2) return scripted([new Error('socket closed')])
    return scripted([text('ok'), done('stop', { inputTokens: 1, outputTokens: 2 })])
  })
  ctx.llm.configure('stub', { policy: { retry: { attempts: 4, baseDelayMs: 0 } } })

  const reply = await ctx.llm.call(chatRequest(), { onAttempt: (report) => { reports.push(report) } })
  assert.equal(reply.text, 'ok')
  assert.equal(calls, 3)
  assert.deepEqual(reports.map((report) => [report.attempt, report.outcome]), [
    [1, 'failed'],
    [2, 'failed'],
    [3, 'completed'],
  ])
  assert.deepEqual(reports[0]?.error, { code: 'RATE_LIMIT', message: 'slow down' })
  assert.deepEqual(reports[1]?.error, {
    code: 'PROVIDER_ERROR',
    message: 'provider "stub" failed: socket closed',
  })
  assert.deepEqual(reports[2]?.usage, { inputTokens: 1, outputTokens: 2 })
  assert.deepEqual(ctx.llm.waits, [0, 0], '每次重试都退避一次')

  // AUTH 不在可重试集合里：只调用一次，直接结束。
  const auth = await bootClocked()
  let authCalls = 0
  auth.llm.register('stub', () => {
    authCalls += 1
    return scripted([new LlmProviderError('AUTH', 'bad key')])
  })
  auth.llm.configure('stub', { policy: { retry: { attempts: 3, baseDelayMs: 0 } } })
  await assert.rejects(auth.llm.call(chatRequest()), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
    assert.deepEqual((error as LlmError).failure, { code: 'AUTH', message: 'bad key' })
    return true
  })
  assert.equal(authCalls, 1)
  assert.deepEqual(auth.llm.waits, [], '不可重试失败不等待')
})

test('32) 退避按指数增长并受 maxDelayMs 限制；RATE_LIMIT 的 retryAfterMs 取较大值', async () => {
  const ctx = await bootClocked()
  ctx.llm.register('stub', () => scripted([new LlmProviderError('PROVIDER_ERROR', 'boom')]))
  ctx.llm.configure('stub', {
    policy: { retry: { attempts: 3, baseDelayMs: 100, maxDelayMs: 150 } },
  })
  assert.deepEqual(await collect(ctx.llm.stream(chatRequest())), [{
    type: 'error',
    code: 'PROVIDER_ERROR',
    message: 'boom',
  }])
  assert.deepEqual(ctx.llm.waits, [100, 150], '指数退避被 maxDelayMs 截断')

  // retryAfterMs 大于退避：等待取 retryAfterMs，不被 maxDelayMs 截断。
  const slow = await bootClocked()
  slow.llm.register('stub', () => scripted([new LlmProviderError('RATE_LIMIT', 'slow down', 400)]))
  slow.llm.configure('stub', {
    policy: { retry: { attempts: 3, baseDelayMs: 100, maxDelayMs: 150 } },
  })
  await collect(slow.llm.stream(chatRequest()))
  assert.deepEqual(slow.llm.waits, [400, 400])

  // retryAfterMs 小于退避：保留指数退避。
  const quick = await bootClocked()
  quick.llm.register('stub', () => scripted([new LlmProviderError('RATE_LIMIT', 'slow down', 20)]))
  quick.llm.configure('stub', { policy: { retry: { attempts: 2, baseDelayMs: 100 } } })
  await collect(quick.llm.stream(chatRequest()))
  assert.deepEqual(quick.llm.waits, [100])
})

test('33) fallback 链：失败切到目标、attempt 连续编号、全失败抛最后失败与尝试列表', async () => {
  const ctx = await bootClocked()
  const seenRoutes: ModelRoute[] = []
  ctx.llm.register('stub', () => scripted([new LlmProviderError('AUTH', 'bad key')]))
  ctx.llm.register('backup', (route) => {
    seenRoutes.push(route)
    return scripted([text(`via ${route.model}`), done('stop')])
  })
  ctx.llm.configure('stub', { policy: { fallback: [{ provider: 'backup' }] } })

  const reports: LlmAttemptReport[] = []
  const reply = await ctx.llm.call(chatRequest(), { onAttempt: (report) => { reports.push(report) } })
  assert.equal(reply.text, 'via stub-1', 'fallback 未给 model 时沿用请求里的模型')
  assert.deepEqual(seenRoutes, [{ provider: 'backup', model: 'stub-1' }])
  assert.deepEqual(
    reports.map((report) => [report.attempt, report.provider, report.model, report.outcome]),
    [
      [1, 'stub', 'stub-1', 'failed'],
      [2, 'backup', 'stub-1', 'completed'],
    ],
  )

  // 显式 model 的 fallback 目标用它自己的模型；编号继续连续。
  const explicit = await bootClocked()
  const routes: ModelRoute[] = []
  explicit.llm.register('stub', () => scripted([new LlmProviderError('PROVIDER_ERROR', 'boom')]))
  explicit.llm.register('backup', (route) => {
    routes.push(route)
    return scripted([done('stop')])
  })
  explicit.llm.configure('stub', {
    policy: {
      retry: { attempts: 2, baseDelayMs: 0 },
      fallback: [{ provider: 'backup', model: 'backup-2' }],
    },
  })
  const explicitReports: LlmAttemptReport[] = []
  await explicit.llm.call(chatRequest(), {
    onAttempt: (report) => { explicitReports.push(report) },
  })
  assert.deepEqual(routes, [{ provider: 'backup', model: 'backup-2' }])
  assert.deepEqual(
    explicitReports.map((report) => [report.attempt, report.model, report.outcome]),
    [
      [1, 'stub-1', 'failed'],
      [2, 'stub-1', 'failed'],
      [3, 'backup-2', 'completed'],
    ],
  )

  // 全部失败：中间未注册的链位也算失败，最终抛最后失败并列出尝试过的 route。
  const all = await bootClocked()
  all.llm.register('stub', () => scripted([new LlmProviderError('RATE_LIMIT', 'slow down')]))
  all.llm.configure('stub', {
    policy: { fallback: [{ provider: 'missing' }, { provider: 'spare', model: 'spare-2' }] },
  })
  await assert.rejects(all.llm.call(chatRequest()), (error: unknown) => {
    assert.ok(llmError('LLM_PROVIDER_FAILED')(error))
    assert.deepEqual((error as LlmError).failure, {
      code: 'PROVIDER_ERROR',
      message: 'no llm provider registered for "spare"',
    })
    assert.match(
      (error as Error).message,
      /tried stub\/stub-1 → missing\/stub-1 → spare\/spare-2/,
    )
    assert.match((error as Error).message, /PROVIDER_ERROR/)
    return true
  })
})

test('34) concurrency 限流：第二个 attempt 排队，释放后放行', async () => {
  const ctx = await boot()
  let started = 0
  const releases: Array<() => void> = []
  ctx.llm.register('stub', () => ({
    async *stream() {
      started += 1
      await new Promise<void>((resolve) => releases.push(resolve))
      yield done('stop')
    },
  }))
  ctx.llm.configure('stub', { policy: { limits: { concurrency: 1 } } })

  const first = ctx.llm.call(chatRequest())
  const second = ctx.llm.call(chatRequest())
  await flush()
  assert.equal(started, 1, '并发上限挡住第二个 attempt')

  releases[0]!()
  await flush()
  assert.equal(started, 2, '第一个 attempt 结束后放行第二个')
  releases[1]!()
  assert.equal((await first).finishReason, 'stop')
  assert.equal((await second).finishReason, 'stop')
})

test('35) requestsPerMinute 按 attempt 计数：重试也要排队到窗口释放', async () => {
  const ctx = await bootClocked()
  let calls = 0
  ctx.llm.register('stub', () => {
    calls += 1
    return calls === 1
      ? scripted([new LlmProviderError('RATE_LIMIT', 'slow down')])
      : scripted([text('ok'), done('stop')])
  })
  ctx.llm.configure('stub', {
    policy: {
      retry: { attempts: 2, baseDelayMs: 0 },
      limits: { requestsPerMinute: 1 },
    },
  })

  const reply = await ctx.llm.call(chatRequest())
  assert.equal(reply.text, 'ok')
  assert.equal(calls, 2)
  // 第一次 attempt 在 t=0 放行；重试 attempt 必须等窗口滑出 60 秒。
  assert.deepEqual(ctx.llm.waits, [0, 60_000])
  assert.equal(ctx.llm.time, 60_000)
})

test('36) 排队等配额时可被调用方取消，不发起第二个 attempt', async () => {
  const ctx = await boot()
  let release: (() => void) | undefined
  let started = 0
  ctx.llm.register('stub', () => ({
    async *stream() {
      started += 1
      await new Promise<void>((resolve) => {
        release = resolve
      })
      yield done('stop')
    },
  }))
  ctx.llm.configure('stub', { policy: { limits: { concurrency: 1 } } })

  const first = ctx.llm.call(chatRequest())
  await flush()
  const controller = new AbortController()
  const second = collect(ctx.llm.stream(chatRequest(), { signal: controller.signal }))
  await flush()
  controller.abort()
  assert.deepEqual(await second, [{
    type: 'aborted',
    code: 'ABORTED',
    message: 'provider "stub" aborted: call cancelled',
  }])
  assert.equal(started, 1)

  release!()
  assert.equal((await first).finishReason, 'stop')
})

test('37) abort 不重试不 fallback，report outcome=cancelled', async () => {
  const ctx = await bootClocked()
  const reports: LlmAttemptReport[] = []
  const controller = new AbortController()
  let fallbackCalls = 0
  ctx.llm.register('stub', () => scripted(
    [text('partial'), new Error('socket closed')],
    () => controller.abort(),
  ))
  ctx.llm.register('backup', () => {
    fallbackCalls += 1
    return scripted([done('stop')])
  })
  ctx.llm.configure('stub', {
    policy: {
      retry: { attempts: 3, baseDelayMs: 0 },
      fallback: [{ provider: 'backup' }],
    },
  })

  const events = await collect(ctx.llm.stream(chatRequest(), {
    signal: controller.signal,
    onAttempt: (report) => { reports.push(report) },
  }))
  assert.deepEqual(events.map((event) => event.type), ['text-delta', 'aborted'])
  assert.equal(reports.length, 1)
  assert.equal(reports[0]?.attempt, 1)
  assert.equal(reports[0]?.outcome, 'cancelled')
  assert.deepEqual(reports[0]?.error, {
    code: 'ABORTED',
    message: 'provider "stub" aborted: socket closed',
  })
  assert.equal(fallbackCalls, 0)
  assert.deepEqual(ctx.llm.waits, [], '取消不进入退避')
})

test('38) 成功 attempt 报告带 usage 与计时', async () => {
  const ctx = await bootClocked()
  ctx.llm.register('stub', () => scripted([
    text('ok'),
    done('stop', { inputTokens: 4, outputTokens: 6 }),
  ]))
  const reports: LlmAttemptReport[] = []
  const reply = await ctx.llm.call(chatRequest(), {
    onAttempt: (report) => {
      reports.push(report)
    },
  })
  assert.equal(reply.text, 'ok')
  assert.deepEqual(reply.usage, { inputTokens: 4, outputTokens: 6 })
  assert.equal(reports.length, 1)
  // 假时钟停在 0：两个时间差都是 0，形状逐字可比。
  assert.deepEqual(reports[0], {
    attempt: 1,
    provider: 'stub',
    model: 'stub-1',
    outcome: 'completed',
    usage: { inputTokens: 4, outputTokens: 6 },
    durationMs: 0,
    firstTokenMs: 0,
  })
})

test('38b) onAttempt 抛错让调用失败：观察者不能替调用方吞掉失败', async () => {
  const ctx = await bootClocked()
  ctx.llm.register('stub', () => scripted([
    text('ok'),
    done('stop', { inputTokens: 4, outputTokens: 6 }),
  ]))
  await assert.rejects(
    ctx.llm.call(chatRequest(), {
      onAttempt: () => {
        throw new Error('observer exploded')
      },
    }),
    /observer exploded/,
  )
})

test('39) policy 配置校验：非法策略记为配置失败并点名字段；视图带上 policy', async () => {
  const ctx = await boot()
  ctx.llm.mountProvider(stubDescriptor(), () => scripted([done('stop')]))

  const cases: Array<[string, LlmProviderConfig, RegExp]> = [
    ['attempts 为 0', { policy: { retry: { attempts: 0 } } }, /config\.policy\.retry\.attempts/],
    ['attempts 非整数', { policy: { retry: { attempts: 1.5 } } }, /attempts/],
    [
      'baseDelayMs 为负',
      { policy: { retry: { attempts: 1, baseDelayMs: -1 } } },
      /config\.policy\.retry\.baseDelayMs/,
    ],
    ['fallback 不是数组', { policy: { fallback: 'x' as never } }, /config\.policy\.fallback/],
    [
      'fallback 目标 provider 为空白',
      { policy: { fallback: [{ provider: '  ' }] } },
      /fallback\[0\]\.provider/,
    ],
    [
      'fallback 目标 model 为空白',
      { policy: { fallback: [{ provider: 'other', model: ' ' }] } },
      /fallback\[0\]\.model/,
    ],
    [
      'concurrency 为 0',
      { policy: { limits: { concurrency: 0 } } },
      /limits\.concurrency/,
    ],
    [
      'requestsPerMinute 为负',
      { policy: { limits: { requestsPerMinute: -5 } } },
      /limits\.requestsPerMinute/,
    ],
  ]
  for (const [label, config, message] of cases) {
    const info = ctx.llm.configure('stub', config)
    assert.equal(info.configured, false, label)
    assert.match(info.error ?? '', message, label)
  }
  assert.equal(ctx.llm.has(ROUTE), false)

  const good = ctx.llm.configure('stub', {
    policy: {
      retry: { attempts: 2, maxDelayMs: 10 },
      fallback: [{ provider: 'other', model: 'm' }],
      limits: { concurrency: 2 },
    },
  })
  assert.equal(good.configured, true)
  assert.deepEqual(good.policy, {
    retry: { attempts: 2, maxDelayMs: 10 },
    fallback: [{ provider: 'other', model: 'm' }],
    limits: { concurrency: 2 },
  })
  assert.deepEqual(ctx.llm.listProviders()[0]?.policy, good.policy)
  assert.equal(Object.isFrozen(good.policy), true)
  assert.equal(Object.isFrozen(good.policy?.retry), true)
  assert.equal(Object.isFrozen(good.policy?.fallback), true)
  assert.equal(Object.isFrozen(good.policy?.fallback?.[0]), true)
  assert.equal(Object.isFrozen(good.policy?.limits), true)

  // 挂载时给出的策略同样生效并出现在视图里。
  const mounted = await boot()
  mounted.llm.mountProvider(stubDescriptor(), () => scripted([done('stop')]), {
    policy: { retry: { attempts: 2 } },
  })
  assert.deepEqual(mounted.llm.listProviders()[0]?.policy, { retry: { attempts: 2 } })
})

test('40) 已经产出事件的失败不重试、不切换 fallback', async () => {
  const ctx = await bootClocked()
  let primaryCalls = 0
  let backupCalls = 0
  ctx.llm.register('stub', () => {
    primaryCalls += 1
    return scripted([text('partial'), new Error('socket closed')])
  })
  ctx.llm.register('backup', () => {
    backupCalls += 1
    return scripted([text('other'), done('stop')])
  })
  ctx.llm.configure('stub', {
    policy: {
      retry: { attempts: 3, baseDelayMs: 0 },
      fallback: [{ provider: 'backup' }],
    },
  })

  const reports: LlmAttemptReport[] = []
  const events = await collect(ctx.llm.stream(chatRequest(), {
    onAttempt: (report) => { reports.push(report) },
  }))
  assert.deepEqual(events, [
    text('partial'),
    { type: 'error', code: 'PROVIDER_ERROR', message: 'provider "stub" failed: socket closed' },
  ])
  assert.equal(primaryCalls, 1)
  assert.equal(backupCalls, 0)
  assert.equal(reports.length, 1)
  assert.equal(reports[0]?.outcome, 'failed')
  assert.deepEqual(ctx.llm.waits, [], '已经产出事件的 attempt 不进入退避')
})

test('41) streamResolved 转发图片已解析的请求并支持 onAttempt', async () => {
  const ctx = await bootClocked()
  const seen: ChatRequest[] = []
  ctx.llm.register('stub', () => scripted([
    text('ok'),
    done('stop', { inputTokens: 2, outputTokens: 3 }),
  ], (request) => seen.push(request)))

  const resolved: ResolvedChatRequest = {
    route: ROUTE,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', mediaType: 'image/png', data: 'AAAA' },
      ],
    }],
  }
  const reports: LlmAttemptReport[] = []
  assert.deepEqual(
    await collect(ctx.llm.streamResolved(resolved, {
      onAttempt: (report) => { reports.push(report) },
    })),
    [text('ok'), done('stop', { inputTokens: 2, outputTokens: 3 })],
  )
  assert.equal(Array.isArray(seen[0]?.messages[0]?.content), true)
  assert.equal(reports.length, 1)
  assert.deepEqual(reports[0], {
    attempt: 1,
    provider: 'stub',
    model: 'stub-1',
    outcome: 'completed',
    usage: { inputTokens: 2, outputTokens: 3 },
    durationMs: 0,
    firstTokenMs: 0,
  })
})

test('42) attempt 计时：firstTokenMs 取首个非终止事件，durationMs 取终止事件；没有事件时只有 durationMs', async () => {
  const ctx = await bootClocked()
  ctx.llm.time = 100
  const reports: LlmAttemptReport[] = []
  ctx.llm.register('stub', () => ({
    async *stream() {
      // 第一个非终止事件在 t=130，终止事件在 t=175。
      ctx.llm.time = 130
      yield text('he')
      ctx.llm.time = 175
      yield done('stop')
    },
  }))
  await ctx.llm.call(chatRequest(), { onAttempt: (report) => { reports.push(report) } })
  assert.equal(reports.length, 1)
  assert.equal(reports[0]?.firstTokenMs, 30)
  assert.equal(reports[0]?.durationMs, 75)
  assert.equal(Number.isInteger(reports[0]?.durationMs), true)
  assert.equal(Number.isInteger(reports[0]?.firstTokenMs), true)

  // 一上来就抛错：没有产出任何事件，报告只有 durationMs，没有 firstTokenMs。
  const failing = await bootClocked()
  failing.llm.time = 500
  const failedReports: LlmAttemptReport[] = []
  failing.llm.register('stub', () => ({
    async *stream() {
      failing.llm.time = 540
      throw new Error('boom')
    },
  }))
  await assert.rejects(
    failing.llm.call(chatRequest(), { onAttempt: (report) => { failedReports.push(report) } }),
    /boom/,
  )
  assert.equal(failedReports.length, 1)
  assert.equal(failedReports[0]?.firstTokenMs, undefined)
  assert.equal(failedReports[0]?.durationMs, 40)
  assert.deepEqual(Object.keys(failedReports[0]!).sort(), [
    'attempt',
    'durationMs',
    'error',
    'model',
    'outcome',
    'provider',
  ])
})

test('43) 消息构造器：最小形状校验、深拷贝并冻结、可选字段缺省不出现', () => {
  const blocks = [{ type: 'text' as const, text: 'hi' }]
  const user = userMessage(blocks)
  assert.deepEqual(user, { role: 'user', content: [{ type: 'text', text: 'hi' }] })
  assert.equal(Object.isFrozen(user), true)
  assert.equal(Object.isFrozen(user.content), true)
  assert.equal(Object.isFrozen((user.content as readonly unknown[])[0]), true)
  assert.notEqual(user.content, blocks, '正文数组是深拷贝')
  blocks[0]!.text = 'changed'
  assert.equal((user.content as readonly { text: string }[])[0]?.text, 'hi')

  assert.deepEqual(systemMessage('sys'), { role: 'system', content: 'sys' })

  const calls = [{ callId: 'c1', name: 'read', arguments: '{}' }]
  const assistant = assistantMessage('ok', { toolCalls: calls })
  assert.deepEqual(assistant, {
    role: 'assistant',
    content: 'ok',
    toolCalls: [{ callId: 'c1', name: 'read', arguments: '{}' }],
  })
  assert.equal(Object.isFrozen(assistant.toolCalls), true)
  assert.equal(Object.isFrozen(assistant.toolCalls?.[0]), true)
  assert.notEqual(assistant.toolCalls, calls)
  assert.deepEqual(Object.keys(assistantMessage('ok')), ['role', 'content'])

  assert.deepEqual(toolResultMessage('c1', 'done'), {
    role: 'tool',
    content: 'done',
    toolCallId: 'c1',
  })
  assert.deepEqual(Object.keys(toolResultMessage('c1', 'done', { name: 'read' })).sort(), [
    'content',
    'name',
    'role',
    'toolCallId',
  ])

  assert.throws(() => toolResultMessage('', 'x'), /toolCallId/)
  assert.throws(() => userMessage([]), /content blocks must not be empty/)
})

test('44) reasoning 块只允许 assistant 历史；done.reasoning 随终止事件返回，call 忽略它', async () => {
  const ctx = await boot()
  const reasoning = [
    { type: 'reasoning' as const, text: 'think', signature: 'sig' },
    { type: 'reasoning' as const, text: 'more' },
  ]
  const steps: Step[] = [text('answer'), { type: 'done', finishReason: 'stop', reasoning }]
  ctx.llm.register('stub', () => scripted(steps))

  assert.deepEqual(await collect(ctx.llm.stream(chatRequest())), steps)

  // 聚合回复只有正文与工具调用：done.reasoning 被忽略，不报错也不聚合。
  assert.deepEqual(await ctx.llm.call(chatRequest()), {
    text: 'answer',
    toolCalls: [],
    finishReason: 'stop',
  })

  // assistant 历史可以带推理块；signature 可选。
  const accepted = chatRequest({
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'think' },
          { type: 'text', text: 'answer' },
        ],
      },
    ],
  })
  assert.equal((await ctx.llm.call(accepted)).text, 'answer')

  // 其它角色带推理块、推理正文为空、signature 为空串都是 LLM_INVALID_REQUEST。
  const bad: ChatRequest[] = [
    chatRequest({ messages: [{ role: 'user', content: [{ type: 'reasoning', text: 'x' }] as never }] }),
    chatRequest({ messages: [{ role: 'system', content: [{ type: 'reasoning', text: 'x' }] as never }] }),
    chatRequest({
      messages: [{ role: 'tool', toolCallId: 'c1', content: [{ type: 'reasoning', text: 'x' }] as never }],
    }),
    chatRequest({ messages: [{ role: 'assistant', content: [{ type: 'reasoning', text: '' }] as never }] }),
    chatRequest({
      messages: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'x', signature: '' }] as never }],
    }),
  ]
  for (const request of bad) {
    assert.throws(() => ctx.llm.stream(request), llmError('LLM_INVALID_REQUEST'))
  }
})

