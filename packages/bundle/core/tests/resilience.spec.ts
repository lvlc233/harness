/**
 * `<home>/llm.json` 的 limits/fallback 接线契约：缺省不包装、限流生效、
 * fallback 按声明切换、非法配置只警告不阻断启动。
 *
 * 假工厂用 `llmFactory` 注入，内置 provider 的用例临时清空 key 环境变量，保证
 * 不联网。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import LlmRegistry from '@new-harness/llm'
import type { ChatRequest, ProviderFactory, StreamEvent } from '@new-harness/llm'
import { registerProviders } from '../src/providers.ts'
import { loadProviderConfig } from '../src/llm-config.ts'

/**
 * 建一个空的临时 home。
 * @returns 目录路径。
 */
async function makeHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'harness-resilience-'))
}

/**
 * 在 home 下写 `llm.json`。
 * @param home - harness home。
 * @param config - 配置对象，会被序列化。
 */
async function writeConfig(home: string, config: unknown): Promise<void> {
  await writeFile(join(home, 'llm.json'), JSON.stringify(config), 'utf8')
}

/**
 * 建一个已挂载 `ctx.llm` 的 context。
 * @returns 新建的 context。
 */
async function makeContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.use(LlmRegistry)
  return ctx
}

/** 并发观察状态。 */
interface GateState {
  /** 当前进行中的流数。 */
  active: number
  /** 曾经同时进行中的最大流数。 */
  maxActive: number
  /** 每个已开始流的放行函数。 */
  holds: Array<() => void>
  /** 已开始的调用数。 */
  started: number
}

/**
 * 建一份空的观察状态。
 * @returns 初始观察状态。
 */
function gateState(): GateState {
  return { active: 0, maxActive: 0, holds: [], started: 0 }
}

/**
 * 一个「开始后等测试放行」的假工厂。
 * @param state - 观察状态；放行函数写进它的 `holds`。
 * @returns 记录并发并等待放行的工厂。
 */
function gatedFactory(state: GateState): ProviderFactory {
  return () => ({
    async *stream() {
      state.active += 1
      state.started += 1
      state.maxActive = Math.max(state.maxActive, state.active)
      await new Promise<void>((resolve) => state.holds.push(resolve))
      state.active -= 1
      yield { type: 'done', finishReason: 'stop' } as const
    },
  })
}

/**
 * 排空 `ctx.llm.stream()`。
 * @param ctx - 已有 `ctx.llm` 的 context。
 * @param request - 对话请求。
 * @returns 全部事件，按到达顺序。
 */
async function drain(ctx: Context, request: ChatRequest): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of ctx.llm.stream(request)) events.push(event)
  return events
}

/**
 * 轮询等待条件成立，最多约 1 秒。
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

/** 对话请求。 */
const request: ChatRequest = {
  route: { provider: 'stub', model: 'stub' },
  messages: [{ role: 'user', content: 'hi' }],
}

/**
 * 临时清空内置 provider 的 key 环境变量，让缺 key 的失败发生在联网之前。
 * @param run - 要在这段环境里跑的函数。
 * @returns `run` 的返回值。
 */
async function withoutProviderKeys<T>(run: () => Promise<T>): Promise<T> {
  const names = ['DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']
  const saved = names.map((name) => [name, process.env[name]] as const)
  try {
    for (const name of names) delete process.env[name]
    return await run()
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

test('1) 没有 llm.json 时不做韧性包装，两个调用可并发', async () => {
  const home = await makeHome()
  const ctx = await makeContext()
  const state = gateState()
  const mounted = await registerProviders(ctx, request.route, {
    home,
    llmFactory: gatedFactory(state),
  })
  assert.deepEqual(mounted.warnings, [])
  const first = drain(ctx, request)
  const second = drain(ctx, request)
  await until(() => state.active === 2)
  assert.equal(state.maxActive, 2)
  for (const release of state.holds) release()
  await Promise.all([first, second])
  await ctx.fiber.dispose()
})

test('2) limits.concurrency 生效：第二个调用等第一个结束，并留下已应用诊断', async () => {
  const home = await makeHome()
  await writeConfig(home, { schemaVersion: 1, limits: { concurrency: 1 } })
  const ctx = await makeContext()
  const state = gateState()
  const mounted = await registerProviders(ctx, request.route, {
    home,
    llmFactory: gatedFactory(state),
  })
  assert.deepEqual(mounted.warnings, ['llm.json: limits applied (concurrency=1)'])
  const first = drain(ctx, request)
  await until(() => state.started === 1)
  const second = drain(ctx, request)
  await settle()
  assert.equal(state.started, 1)
  state.holds.shift()?.()
  await until(() => state.started === 2)
  assert.equal(state.maxActive, 1)
  state.holds.shift()?.()
  await Promise.all([first, second])
  await ctx.fiber.dispose()
})

test('3) fallback 在首事件前切换：内置 provider 缺 key 时按链报错并展示诊断', async () => {
  await withoutProviderKeys(async () => {
    const home = await makeHome()
    await writeConfig(home, {
      schemaVersion: 1,
      fallback: [{ provider: 'deepseek', to: 'anthropic' }],
    })
    const ctx = await makeContext()
    const mounted = await registerProviders(ctx, { provider: 'deepseek', model: 'deepseek-chat' }, {
      home,
    })
    assert.deepEqual(mounted.warnings, [
      'llm.json: fallback[0] applied: "deepseek" → "anthropic"',
    ])
    assert.equal(ctx.llm.listProviders().length, 3)
    const events = await drain(ctx, {
      route: { provider: 'deepseek', model: 'deepseek-chat' },
      messages: [{ role: 'user', content: 'hi' }],
    })
    const terminal = events.at(-1)
    assert.equal(terminal?.type, 'error')
    assert.match(
      terminal !== undefined && terminal.type === 'error' ? terminal.message : '',
      /tried deepseek\/deepseek-chat → anthropic\/deepseek-chat/,
    )
    await ctx.fiber.dispose()
  })
})

test('4) fallback 指向未挂载 provider 时只警告，启动与其它 provider 不受影响', async () => {
  await withoutProviderKeys(async () => {
    const home = await makeHome()
    await writeConfig(home, {
      schemaVersion: 1,
      fallback: [
        { provider: 'deepseek', to: 'ghost' },
        { provider: 'ghost', to: 'openai' },
        { provider: 'deepseek', to: 'deepseek' },
      ],
    })
    const ctx = await makeContext()
    const mounted = await registerProviders(ctx, { provider: 'deepseek', model: 'deepseek-chat' }, {
      home,
    })
    assert.deepEqual(mounted.warnings, [
      'llm.json: fallback[0].to "ghost" is not mounted and was ignored',
      'llm.json: fallback[1].provider "ghost" is not mounted and was ignored',
      'llm.json: fallback[2].to "deepseek" must differ from provider and was ignored',
    ])
    assert.equal(ctx.llm.has({ provider: 'deepseek', model: 'deepseek-chat' }), true)
    const events = await drain(ctx, {
      route: { provider: 'deepseek', model: 'deepseek-chat' },
      messages: [{ role: 'user', content: 'hi' }],
    })
    assert.equal(events.at(-1)?.type, 'error')
    await ctx.fiber.dispose()
  })
})

test('5) limits/fallback 合法时被解析，非法字段只丢自己并逐条警告', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    limits: { concurrency: 2, requestsPerMinute: 60, burst: 3 },
    fallback: [
      { provider: 'deepseek', to: 'openai', model: 'gpt-x' },
      { provider: 'deepseek' },
      { provider: 'deepseek', to: 'anthropic', model: ' ' },
    ],
  })
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.limits, { concurrency: 2, requestsPerMinute: 60 })
  assert.deepEqual(loaded.fallback, [{ provider: 'deepseek', to: 'openai', model: 'gpt-x' }])
  assert.deepEqual(loaded.warnings, [
    'llm.json: limits.burst is an unknown field and was ignored',
    'llm.json: fallback[1].to must be a non-empty string',
    'llm.json: fallback[2].model must be a non-empty string',
  ])
})

test('6) limits 字段全非法时不包装、不阻断启动，只留下解析警告', async () => {
  const home = await makeHome()
  await writeConfig(home, { schemaVersion: 1, limits: { concurrency: 0, requestsPerMinute: 'many' } })
  const ctx = await makeContext()
  const state = gateState()
  const mounted = await registerProviders(ctx, request.route, {
    home,
    llmFactory: gatedFactory(state),
  })
  assert.deepEqual(mounted.warnings, [
    'llm.json: limits.concurrency must be a positive integer',
    'llm.json: limits.requestsPerMinute must be a positive integer',
  ])
  const first = drain(ctx, request)
  const second = drain(ctx, request)
  await until(() => state.active === 2)
  for (const release of state.holds) release()
  await Promise.all([first, second])
  await ctx.fiber.dispose()
})
