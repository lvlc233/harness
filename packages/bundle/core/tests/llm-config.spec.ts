/**
 * `<home>/llm.json` 的契约测试：provider 级 `policy` 的解析、apply 与诊断。
 *
 * 覆盖新形状（`providers.<id>.policy`）、旧顶层 `limits`/`fallback` 被当作未知键、
 * 非法策略字段逐项丢弃、fallback 目标过滤、策略传给 `configure()`，以及注入
 * `llmFactory` 时策略仍然生效。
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
import type { ChatRequest, LlmProviderBuilder, ProviderFactory, StreamEvent } from '@new-harness/llm'
import { applyProviderConfigs, registerProviders } from '../src/providers.ts'
import { loadProviderConfig } from '../src/llm-config.ts'

/**
 * 建一个空的临时 home。
 * @returns 目录路径。
 */
async function makeHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'harness-llm-policy-'))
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

/** 对话请求。 */
const request: ChatRequest = {
  route: { provider: 'stub', model: 'stub' },
  messages: [{ role: 'user', content: 'hi' }],
}

test('1) 没有 llm.json 时没有任何配置与诊断', async () => {
  const home = await makeHome()
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, {})
  assert.deepEqual(loaded.warnings, [])
})

test('2) provider 级 policy 解析出 retry/fallback/limits，且不产生 warning', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    providers: {
      deepseek: {
        baseURL: 'https://api.deepseek.test',
        policy: {
          retry: { attempts: 2, baseDelayMs: 250, maxDelayMs: 5000 },
          fallback: [{ provider: 'openai', model: 'gpt-4o' }, { provider: 'anthropic' }],
          limits: { concurrency: 2, requestsPerMinute: 60 },
        },
      },
    },
  })
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.warnings, [])
  assert.deepEqual(loaded.providers, {
    deepseek: {
      baseURL: 'https://api.deepseek.test',
      policy: {
        retry: { attempts: 2, baseDelayMs: 250, maxDelayMs: 5000 },
        fallback: [{ provider: 'openai', model: 'gpt-4o' }, { provider: 'anthropic' }],
        limits: { concurrency: 2, requestsPerMinute: 60 },
      },
    },
  })
})

test('3) 旧顶层 limits/fallback 只按未知顶层键 warning，不生效', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    limits: { concurrency: 1 },
    fallback: [{ provider: 'deepseek', to: 'openai' }],
    providers: { deepseek: { temperature: 0.2 } },
  })
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, { deepseek: { temperature: 0.2 } })
  assert.deepEqual(loaded.warnings, [
    'llm.json: limits is an unknown top-level key and was ignored',
    'llm.json: fallback is an unknown top-level key and was ignored',
  ])
})

test('4) 非法策略字段逐项丢弃：attempts 非法整条 retry 丢弃，maxDelayMs 小于 baseDelayMs 只丢自己', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    providers: {
      deepseek: {
        policy: {
          retry: { attempts: 'many', baseDelayMs: 100 },
          limits: { concurrency: 0, requestsPerMinute: 30 },
        },
      },
      openai: {
        policy: {
          retry: { attempts: 3, baseDelayMs: 500, maxDelayMs: 100 },
        },
      },
    },
  })
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers.deepseek, {
    policy: { limits: { requestsPerMinute: 30 } },
  })
  assert.deepEqual(loaded.providers.openai, {
    policy: { retry: { attempts: 3, baseDelayMs: 500 } },
  })
  assert.deepEqual(loaded.warnings, [
    'llm.json: providers.deepseek.policy.retry.attempts must be a non-negative integer',
    'llm.json: providers.deepseek.policy.limits.concurrency must be a positive integer',
    'llm.json: providers.openai.policy.retry.maxDelayMs must be greater than or equal to baseDelayMs',
  ])
})

test('5) attempts=0 表示不重试：策略里不出现 retry', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    providers: { deepseek: { policy: { retry: { attempts: 0 } } } },
  })
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, { deepseek: {} })
  assert.deepEqual(loaded.warnings, [])
})

test('6) fallback 条目写坏时整条丢弃；未知字段只丢该字段', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    providers: {
      deepseek: {
        policy: {
          fallback: [
            { provider: 'openai', model: 'gpt-4o', to: 'anthropic' },
            { model: 'gpt-x' },
            { provider: 'anthropic', model: ' ' },
            { provider: 'anthropic', model: 'claude-x' },
          ],
        },
      },
    },
  })
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers.deepseek, {
    policy: {
      fallback: [
        { provider: 'openai', model: 'gpt-4o' },
        { provider: 'anthropic', model: 'claude-x' },
      ],
    },
  })
  assert.deepEqual(loaded.warnings, [
    'llm.json: providers.deepseek.policy.fallback[0].to is an unknown field and was ignored',
    'llm.json: providers.deepseek.policy.fallback[1].provider must be a non-empty string',
    'llm.json: providers.deepseek.policy.fallback[2].model must be a non-empty string',
  ])
})

test('7) 策略传给 configure：listProviders() 能看到 policy，并留下 applied 诊断', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    providers: {
      deepseek: {
        policy: {
          retry: { attempts: 2 },
          fallback: [{ provider: 'openai', model: 'gpt-4o' }],
          limits: { concurrency: 2, requestsPerMinute: 60 },
        },
      },
    },
  })
  const ctx = await makeContext()
  const mounted = await registerProviders(ctx, { provider: 'deepseek', model: 'deepseek-chat' }, { home })
  assert.deepEqual(mounted.warnings, [
    'llm.json: providers.deepseek.policy applied (retry=2 fallback=openai/gpt-4o limits=2/60)',
  ])
  const deepseek = ctx.llm.listProviders().find((provider) => provider.id === 'deepseek')
  assert.deepEqual(deepseek?.policy, {
    retry: { attempts: 2 },
    fallback: [{ provider: 'openai', model: 'gpt-4o' }],
    limits: { concurrency: 2, requestsPerMinute: 60 },
  })
  await ctx.fiber.dispose()
})

test('8) fallback 目标未挂载时该条被丢弃并警告，其余策略照常生效', async () => {
  await withoutProviderKeys(async () => {
    const home = await makeHome()
    await writeConfig(home, {
      schemaVersion: 1,
      providers: {
        deepseek: {
          policy: {
            retry: { attempts: 3 },
            fallback: [
              { provider: 'ghost' },
              { provider: 'openai', model: 'gpt-4o' },
              { provider: 'deepseek' },
            ],
          },
        },
      },
    })
    const ctx = await makeContext()
    const mounted = await registerProviders(ctx, { provider: 'deepseek', model: 'deepseek-chat' }, { home })
    assert.deepEqual(mounted.warnings, [
      'llm.json: providers.deepseek.policy.fallback[0].provider "ghost" is not mounted and was ignored',
      'llm.json: providers.deepseek.policy applied (retry=3 fallback=openai/gpt-4o,deepseek/*)',
    ])
    const deepseek = ctx.llm.listProviders().find((provider) => provider.id === 'deepseek')
    assert.deepEqual(deepseek?.policy?.fallback, [
      { provider: 'openai', model: 'gpt-4o' },
      { provider: 'deepseek' },
    ])
    await ctx.fiber.dispose()
  })
})

test('9) 注入 llmFactory 时只注册该 provider，策略仍由 configure 生效并驱动重试', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    providers: {
      stub: {
        policy: {
          retry: { attempts: 2, baseDelayMs: 0 },
          fallback: [{ provider: 'openai' }],
        },
      },
    },
  })
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream() {
      calls += 1
      if (calls === 1) {
        yield { type: 'error', code: 'PROVIDER_ERROR', message: 'boom' } as const
        return
      }
      yield { type: 'text-delta', text: 'ok' } as const
      yield { type: 'done', finishReason: 'stop' } as const
    },
  })
  const ctx = await makeContext()
  const mounted = await registerProviders(ctx, request.route, { home, llmFactory: factory })
  assert.deepEqual(mounted.warnings, [
    'llm.json: providers.stub.policy.fallback[0].provider "openai" is not mounted and was ignored',
    'llm.json: providers.stub.policy applied (retry=2)',
  ])
  const events = await drain(ctx, request)
  assert.equal(calls, 2)
  assert.deepEqual(events, [
    { type: 'text-delta', text: 'ok' },
    { type: 'done', finishReason: 'stop' },
  ])
  await ctx.fiber.dispose()
})

test('11) 顶层 default 解析成部署默认模型；provider 配置照常解析', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
    providers: { deepseek: { temperature: 0.2 } },
  })
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.default, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
  assert.deepEqual(loaded.providers, { deepseek: { temperature: 0.2 } })
  assert.deepEqual(loaded.warnings, [])
  // 没有文件时 default 不出现，route 仍由调用方回落到缺省。
  assert.equal((await loadProviderConfig(await makeHome())).default, undefined)
})

test('12) default.provider 不是已知 provider：丢弃该字段并留 warning，其它配置照常生效', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    default: { provider: 'local-proxy', model: 'x' },
    providers: { deepseek: { temperature: 0.2 } },
  })
  const loaded = await loadProviderConfig(home, { knownProviders: ['deepseek', 'openai', 'anthropic'] })
  assert.equal(loaded.default, undefined)
  assert.deepEqual(loaded.providers, { deepseek: { temperature: 0.2 } })
  assert.deepEqual(loaded.warnings, [
    'llm.json: default.provider "local-proxy" is not a mounted provider and was ignored',
  ])
})

test('13) default.model 为空或 default 不是对象：丢弃整个 default 并留 warning', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    default: { provider: 'deepseek', model: ' ' },
  })
  const blank = await loadProviderConfig(home)
  assert.equal(blank.default, undefined)
  assert.deepEqual(blank.warnings, ['llm.json: default.model must be a non-empty string'])

  await writeConfig(home, { schemaVersion: 1, default: 'deepseek-chat' })
  const scalar = await loadProviderConfig(home)
  assert.equal(scalar.default, undefined)
  assert.deepEqual(scalar.warnings, ['llm.json: default must be an object'])
})

test('14) 只写 default、不写 providers 也是合法配置', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
  })
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, {})
  assert.deepEqual(loaded.default, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
  assert.deepEqual(loaded.warnings, [])
})

test('10) configure 拒绝的配置只留 rejected 诊断，其它 provider 照常生效', async () => {
  const ctx = await makeContext()
  const builder: LlmProviderBuilder = () => ({
    async *stream() {
      yield { type: 'done', finishReason: 'stop' } as const
    },
  })
  ctx.llm.mountProvider({ id: 'alpha' }, builder)
  ctx.llm.mountProvider({ id: 'beta' }, builder)
  const warnings = applyProviderConfigs(ctx, {
    alpha: { baseURL: 'ftp://bad.example.test' },
    beta: { policy: { limits: { concurrency: 1 } } },
  })
  assert.deepEqual(warnings, [
    'llm.json: provider "alpha" config rejected: invalid provider config: config.baseURL must start with "http://" or "https://"',
    'llm.json: providers.beta.policy applied (limits=1/-)',
  ])
  const providers = ctx.llm.listProviders()
  assert.equal(providers.find((provider) => provider.id === 'alpha')?.configured, false)
  assert.deepEqual(providers.find((provider) => provider.id === 'beta')?.policy, {
    limits: { concurrency: 1 },
  })
  await ctx.fiber.dispose()
})
