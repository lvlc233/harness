/**
 * 限流与 fallback 中间件的契约测试：并发排队、每分钟窗口、排队中止、首事件前
 * 切换、首事件后不切换、全部失败的链、可选 `call()` 与缺省不包装。
 *
 * 全部用假 provider 与可注入的时钟，不联网、不 sleep 满一分钟。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LlmError, LlmProviderError } from '@new-harness/llm'
import type {
  ChatReply,
  ChatRequest,
  LlmProvider,
  ModelRoute,
  ProviderFactory,
  StreamEvent,
} from '@new-harness/llm'
import { createLimiter, fallbackProvider, limitProvider } from '../src/index.ts'

/** 测试用的可带非流式入口的 provider 形状；与包内实现同一约定。 */
interface CallableProvider extends LlmProvider {
  call?(request: ChatRequest, signal?: AbortSignal): Promise<ChatReply>
}

/** 主调用请求。 */
const request: ChatRequest = {
  route: { provider: 'primary', model: 'model-a' },
  messages: [{ role: 'user', content: 'hi' }],
}

/** 一个只回 `done` 的 provider。 */
const doneOnly: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'done', finishReason: 'stop' } as const
  },
})

/** 成功回复。 */
const reply: ChatReply = { text: 'ok', toolCalls: [], finishReason: 'stop' }

/** 排队/并发测试共享的观察状态。 */
interface GateState {
  /** 当前进行中的流数。 */
  active: number
  /** 曾经同时进行中的最大流数。 */
  maxActive: number
  /** 已开始的模型名，按开始顺序。 */
  started: string[]
  /** 每个已开始流的放行函数，按开始顺序。 */
  holds: Array<() => void>
}

/**
 * 建一份空的观察状态。
 * @returns 初始观察状态。
 */
function gateState(): GateState {
  return { active: 0, maxActive: 0, started: [], holds: [] }
}

/**
 * 一个「开始后等测试放行」的 provider 工厂。
 * @param state - 观察状态；放行函数写进它的 `holds`。
 * @returns 记录开始并等待放行的工厂。
 */
function gatedFactory(state: GateState): ProviderFactory {
  return (route) => ({
    async *stream() {
      state.active += 1
      state.maxActive = Math.max(state.maxActive, state.active)
      state.started.push(route.model)
      await new Promise<void>((resolve) => state.holds.push(resolve))
      state.active -= 1
      yield { type: 'done', finishReason: 'stop' } as const
    },
  })
}

/**
 * 排空一条 provider 流。
 * @param provider - 要调用的 provider。
 * @param req - 请求。
 * @param signal - 可选的取消信号。
 * @returns 全部事件，按到达顺序。
 */
async function drain(
  provider: LlmProvider,
  req: ChatRequest,
  signal?: AbortSignal,
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of provider.stream(req, signal)) events.push(event)
  return events
}

/**
 * 轮询等待条件成立，最多约 1 秒；条件迟迟不成立时抛错，避免测试静默挂住。
 * @param condition - 要等待的条件。
 */
async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('condition was not met in time')
}

/** 等几个宏任务，给「如果没有限流就会开始」留出机会。 */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 30))
}

test('1) concurrency=1 时第二个调用排队，第一个结束后才放行', async () => {
  const state = gateState()
  const factory = limitProvider(gatedFactory(state), { concurrency: 1 })
  const first = drain(factory({ provider: 'p', model: 'one' }), request)
  await until(() => state.started.length === 1)
  const second = drain(factory({ provider: 'p', model: 'two' }), request)
  await settle()
  assert.deepEqual(state.started, ['one'])
  state.holds.shift()?.()
  await until(() => state.started.length === 2)
  assert.deepEqual(state.started, ['one', 'two'])
  assert.equal(state.maxActive, 1)
  state.holds.shift()?.()
  await Promise.all([first, second])
  assert.equal(state.maxActive, 1)
})

test('2) requestsPerMinute 用滑动窗口排队，注入时钟推进后放行', async () => {
  let clock = 0
  const starts: number[] = []
  const factory: ProviderFactory = () => ({
    async *stream() {
      starts.push(clock)
      yield { type: 'done', finishReason: 'stop' } as const
    },
  })
  const provider = limitProvider(factory, { requestsPerMinute: 1, now: () => clock })
  await drain(provider(request.route), request)
  const queued = drain(provider(request.route), request)
  await settle()
  assert.deepEqual(starts, [0])
  clock = 60_000
  await until(() => starts.length === 2)
  await queued
  assert.deepEqual(starts, [0, 60_000])
})

test('3) 排队中被中止立即退出队列，不占位也不放行', async () => {
  const state = gateState()
  const factory = limitProvider(gatedFactory(state), { concurrency: 1 })
  const first = drain(factory({ provider: 'p', model: 'one' }), request)
  await until(() => state.started.length === 1)
  const controller = new AbortController()
  const aborted = drain(factory({ provider: 'p', model: 'two' }), request, controller.signal)
  await settle()
  controller.abort()
  await assert.rejects(
    aborted,
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  )
  assert.deepEqual(state.started, ['one'])
  const third = drain(factory({ provider: 'p', model: 'three' }), request)
  state.holds.shift()?.()
  await until(() => state.started.length === 2)
  assert.deepEqual(state.started, ['one', 'three'])
  state.holds.shift()?.()
  await Promise.all([first, third])
})

test('4) 首事件前失败切到下一个，route 换成目标 provider 与模型', async () => {
  const seen: ModelRoute[] = []
  const primary: ProviderFactory = () => ({
    async *stream() {
      throw new Error('primary down')
    },
  })
  const backup: ProviderFactory = (route) => {
    seen.push(route)
    return {
      async *stream(targetRequest) {
        seen.push(targetRequest.route)
        yield { type: 'text-delta', text: 'fallback text' } as const
        yield { type: 'done', finishReason: 'stop' } as const
      },
    }
  }
  const factory = fallbackProvider(primary, [
    { provider: 'backup', model: 'model-b', factory: backup },
  ])
  const events = await drain(factory(request.route), request)
  const expected: ModelRoute = { provider: 'backup', model: 'model-b' }
  assert.deepEqual(seen, [expected, expected])
  assert.deepEqual(events.map((event) => event.type), ['text-delta', 'done'])
})

test('5) 首事件后失败不切换：抛错原样抛，终止事件原样转发', async () => {
  let backupCalls = 0
  const backup: ProviderFactory = () => {
    backupCalls += 1
    return doneOnly({ provider: 'backup', model: 'model-b' })
  }
  const throwing: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'text-delta', text: 'partial' } as const
      throw new Error('mid-stream broken')
    },
  })
  const throwingFactory = fallbackProvider(throwing, [
    { provider: 'backup', factory: backup },
  ])
  await assert.rejects(drain(throwingFactory(request.route), request), /mid-stream broken/)
  assert.equal(backupCalls, 0)

  const failing: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'text-delta', text: 'partial' } as const
      yield { type: 'error', code: 'PROVIDER_ERROR', message: 'stream broke' } as const
    },
  })
  const failingFactory = fallbackProvider(failing, [{ provider: 'backup', factory: backup }])
  const events = await drain(failingFactory(request.route), request)
  assert.deepEqual(events.map((event) => event.type), ['text-delta', 'error'])
  assert.equal(backupCalls, 0)

  // 已产出事件但流没给终止事件：同样不切换，缺的终止事件交给注册表补。
  const truncated: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'text-delta', text: 'partial' } as const
    },
  })
  const truncatedFactory = fallbackProvider(truncated, [{ provider: 'backup', factory: backup }])
  const truncatedEvents = await drain(truncatedFactory(request.route), request)
  assert.deepEqual(truncatedEvents.map((event) => event.type), ['text-delta'])
  assert.equal(backupCalls, 0)
})

test('6) 全部失败抛带尝试链的错误，failure 保留最后一次失败的码', async () => {
  const primary: ProviderFactory = () => ({
    async *stream() {
      throw new LlmProviderError('RATE_LIMIT', 'primary slow down')
    },
  })
  const backup: ProviderFactory = () => ({
    async *stream() {
      throw new LlmProviderError('AUTH', 'backup rejected')
    },
  })
  const factory = fallbackProvider(primary, [
    { provider: 'backup', model: 'model-b', factory: backup },
  ])
  await assert.rejects(drain(factory(request.route), request), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'LLM_PROVIDER_FAILED')
    assert.match(error.message, /tried primary\/model-a → backup\/model-b/)
    assert.match(error.message, /backup rejected/)
    assert.deepEqual(error.failure, { code: 'AUTH', message: 'backup rejected' })
    return true
  })
})

test('7) 默认不因 aborted 首事件切换，error-and-abort 才切换', async () => {
  const abortedOnly: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'aborted', code: 'ABORTED', message: 'provider side abort' } as const
    },
  })
  const backup: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'text-delta', text: 'fallback text' } as const
      yield { type: 'done', finishReason: 'stop' } as const
    },
  })
  const target = [{ provider: 'backup', factory: backup }]
  const pushed = await drain(fallbackProvider(abortedOnly, target)(request.route), request)
  assert.deepEqual(pushed.map((event) => event.type), ['aborted'])
  const switched = await drain(
    fallbackProvider(abortedOnly, target, { on: 'error-and-abort' })(request.route),
    request,
  )
  assert.deepEqual(switched.map((event) => event.type), ['text-delta', 'done'])
})

test('8) 没有 call() 的 provider 不暴露 call，fallback 的 call 会跳过它', async () => {
  const streamOnly: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'done', finishReason: 'stop' } as const
    },
  })
  const limited = limitProvider(streamOnly, { concurrency: 1 })
  assert.equal('call' in limited(request.route), false)

  const withCall: ProviderFactory = () => {
    const provider: CallableProvider = {
      async *stream() {
        yield { type: 'done', finishReason: 'stop' } as const
      },
      async call() {
        return reply
      },
    }
    return provider
  }
  const fallback = fallbackProvider(streamOnly, [{ provider: 'backup', factory: withCall }])
  const provider = fallback(request.route) as CallableProvider
  const call = provider.call
  assert.ok(call !== undefined)
  const result = await call(request)
  assert.equal(result.text, 'ok')
})

test('9) call() 首事件前失败同样切换，全部失败时错误链完整', async () => {
  const primary: ProviderFactory = () => {
    const provider: CallableProvider = {
      async *stream() {
        yield { type: 'done', finishReason: 'stop' } as const
      },
      async call() {
        throw new LlmProviderError('RATE_LIMIT', 'primary call limited')
      },
    }
    return provider
  }
  let backupCalls = 0
  const backup: ProviderFactory = () => {
    const provider: CallableProvider = {
      async *stream() {
        yield { type: 'done', finishReason: 'stop' } as const
      },
      async call() {
        backupCalls += 1
        return { text: 'backup reply', toolCalls: [], finishReason: 'stop' as const }
      },
    }
    return provider
  }
  const provider = fallbackProvider(primary, [
    { provider: 'backup', model: 'model-b', factory: backup },
  ])(request.route) as CallableProvider
  const call = provider.call
  assert.ok(call !== undefined)
  const result = await call(request)
  assert.equal(result.text, 'backup reply')
  assert.equal(backupCalls, 1)

  const streamOnly: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'done', finishReason: 'stop' } as const
    },
  })
  const exhausted = fallbackProvider(streamOnly, [
    { provider: 'backup', factory: streamOnly },
  ])(request.route) as CallableProvider
  const failingCall = exhausted.call
  assert.ok(failingCall !== undefined)
  await assert.rejects(failingCall(request), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.match(error.message, /tried primary\/model-a → backup\/model-a/)
    assert.match(error.message, /does not support non-streaming call\(\)/)
    return true
  })
})

test('10) 缺省或非法限制不包装：工厂原样返回', () => {
  const factory: ProviderFactory = doneOnly
  assert.equal(limitProvider(factory, {}), factory)
  assert.equal(limitProvider(factory, { concurrency: 0 }), factory)
  assert.equal(limitProvider(factory, { requestsPerMinute: -5 }), factory)
  assert.equal(limitProvider(factory, { concurrency: 1.5 }), factory)
  assert.equal(createLimiter({}), undefined)
})

test('11) createLimiter 在多个 provider 间共享并发配额', async () => {
  const state = gateState()
  const limiter = createLimiter({ concurrency: 1 })
  assert.ok(limiter !== undefined)
  const first = drain(limiter.wrap(gatedFactory(state)({ provider: 'a', model: 'one' })), request)
  await until(() => state.started.length === 1)
  const second = drain(limiter.wrap(gatedFactory(state)({ provider: 'b', model: 'two' })), request)
  await settle()
  assert.deepEqual(state.started, ['one'])
  state.holds.shift()?.()
  await until(() => state.started.length === 2)
  assert.deepEqual(state.started, ['one', 'two'])
  state.holds.shift()?.()
  await Promise.all([first, second])
})

test('12) 流抛错也会归还配额，后续调用能继续', async () => {
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream() {
      calls += 1
      if (calls === 1) throw new Error('first call broke')
      yield { type: 'done', finishReason: 'stop' } as const
    },
  })
  const provider = limitProvider(factory, { concurrency: 1 })
  await assert.rejects(drain(provider(request.route), request), /first call broke/)
  const events = await drain(provider(request.route), request)
  assert.deepEqual(events.map((event) => event.type), ['done'])
})
