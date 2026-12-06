/**
 * `<home>/llm.json` 的契约测试：解析、warning 与 apply 语义。
 *
 * 全部用临时目录与假 descriptor，不联网、不读真实 home。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import LlmRegistry from '@new-harness/llm'
import type {
  LlmProviderBuilder,
  LlmProviderDescriptor,
  ProviderFactory,
} from '@new-harness/llm'
import { createHarness } from '../src/index.ts'
import { applyProviderConfigs, loadProviderConfig } from '@new-harness/bundle-core'

/**
 * 建一个空的临时 home。
 * @returns 目录路径。
 */
async function makeHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'harness-llm-config-'))
}

/**
 * 在 home 下写 `llm.json`。
 * @param home - harness home。
 * @param content - 文件正文。
 */
async function writeConfig(home: string, content: string): Promise<void> {
  await writeFile(join(home, 'llm.json'), content, 'utf8')
}

/** 一个只回 `done` 的构建器；契约测试不会真正调用它。 */
const build: LlmProviderBuilder = () => ({
  async *stream() {
    yield { type: 'done', finishReason: 'stop' } as const
  },
})

/** apply 测试用的两个假 provider 描述。 */
const alphaDescriptor: LlmProviderDescriptor = { id: 'alpha' }
const betaDescriptor: LlmProviderDescriptor = { id: 'beta' }

test('1) 缺少 llm.json 时返回空配置与空 warning', async () => {
  const loaded = await loadProviderConfig(await makeHome())
  assert.deepEqual(loaded.providers, {})
  assert.deepEqual(loaded.warnings, [])
})

test('2) 空对象只报 schemaVersion，不抛错', async () => {
  const home = await makeHome()
  await writeConfig(home, '{}')
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, {})
  assert.equal(loaded.warnings.length, 1)
  assert.match(loaded.warnings[0]!, /^llm\.json: schemaVersion must be 1 \(got undefined\)$/)
})

test('3) 合法配置解析出 baseURL 与 apiKeyEnv，不声明模型目录', async () => {
  const home = await makeHome()
  await writeConfig(home, JSON.stringify({
    schemaVersion: 1,
    providers: {
      openai: {
        baseURL: 'https://proxy.example.test/v1',
        apiKeyEnv: 'PROXY_OPENAI_KEY',
      },
    },
  }))
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.warnings, [])
  assert.deepEqual(loaded.providers, {
    openai: {
      baseURL: 'https://proxy.example.test/v1',
      apiKeyEnv: 'PROXY_OPENAI_KEY',
    },
  })
})

test('4) 未知顶层与 provider 字段被忽略；旧的 models 字段也按未知字段丢弃', async () => {
  const home = await makeHome()
  await writeConfig(home, JSON.stringify({
    schemaVersion: 1,
    extra: true,
    providers: {
      openai: { topP: 0.5, models: [{ id: 'm' }] },
    },
  }))
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, { openai: {} })
  assert.deepEqual(loaded.warnings, [
    'llm.json: extra is an unknown top-level key and was ignored',
    'llm.json: providers.openai.topP is an unknown field and was ignored',
    'llm.json: providers.openai.models is an unknown field and was ignored',
  ])
})

test('4b) provider 级生成参数默认值被解析，非法值只丢该字段并留下 warning', async () => {
  const home = await makeHome()
  await writeConfig(home, JSON.stringify({
    schemaVersion: 1,
    providers: {
      deepseek: { reasoningEffort: 'high', maxTokens: 8192, temperature: 0.2 },
      openai: { reasoningEffort: ' ', maxTokens: 0, temperature: 2.5 },
    },
  }))
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, {
    deepseek: { reasoningEffort: 'high', maxTokens: 8192, temperature: 0.2 },
    // 非法值逐字段丢弃，provider 本身仍然保留。
    openai: {},
  })
  assert.deepEqual(loaded.warnings, [
    'llm.json: providers.openai.reasoningEffort must be a non-empty string',
    'llm.json: providers.openai.maxTokens must be a positive integer',
    'llm.json: providers.openai.temperature must be a number within [0,2]',
  ])
})

test('5) 坏 JSON 只留一条 warning，不抛出', async () => {
  const home = await makeHome()
  await writeConfig(home, '{ "schemaVersion": 1, ')
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, {})
  assert.equal(loaded.warnings.length, 1)
  assert.match(loaded.warnings[0]!, /^llm\.json: invalid JSON: /)
})

test('6) 顶层不是对象时返回空配置并警告', async () => {
  const home = await makeHome()
  await writeConfig(home, '[]')
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, {})
  assert.deepEqual(loaded.warnings, ['llm.json: top-level value must be an object'])
})

test('7) schemaVersion 不是 1 只告警，仍解析 providers', async () => {
  const home = await makeHome()
  await writeConfig(home, JSON.stringify({
    schemaVersion: 2,
    providers: { deepseek: { temperature: 0.2 } },
  }))
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, { deepseek: { temperature: 0.2 } })
  assert.deepEqual(loaded.warnings, ['llm.json: schemaVersion must be 1 (got 2)'])
})

test('8) apply 让 configure 生效，坏配置只影响自己，未知 id 记 warning', async () => {
  const ctx = new Context()
  await ctx.use(LlmRegistry)
  ctx.llm.mountProvider(alphaDescriptor, build)
  ctx.llm.mountProvider(betaDescriptor, build)
  const warnings = applyProviderConfigs(ctx, {
    alpha: {
      baseURL: 'https://alpha.example.test/v1',
      apiKeyEnv: 'ALPHA_KEY',
    },
    beta: { baseURL: 'ftp://beta.example.test' },
    ghost: { baseURL: 'https://ghost.example.test/v1' },
  })
  const providers = ctx.llm.listProviders()
  const alpha = providers.find((provider) => provider.id === 'alpha')
  const beta = providers.find((provider) => provider.id === 'beta')
  assert.equal(alpha?.configured, true)
  // 目录只能由 refreshModels() 写入；mount/configure 之后缓存仍为空。
  assert.deepEqual(alpha?.models, [])
  assert.equal(beta?.configured, false)
  assert.match(beta?.error ?? '', /^invalid provider config: /)
  assert.deepEqual(warnings, [
    'llm.json: provider "beta" config rejected: ' + (beta?.error ?? ''),
    'llm.json: unknown provider "ghost"',
  ])
  await ctx.fiber.dispose()
})

test('9) createHarness 把 llm.json 诊断放上 llmWarnings，注入工厂仍可对话', async () => {
  const home = await makeHome()
  await writeConfig(home, JSON.stringify({
    schemaVersion: 1,
    providers: {
      deepseek: { temperature: 0.2 },
      ghost: { baseURL: 'https://ghost.example.test/v1' },
    },
  }))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-llm-config-cwd-'))
  const factory: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, llmFactory: factory })
  assert.deepEqual(harness.llmWarnings, ['llm.json: unknown provider "ghost"'])
  const deepseek = harness.ctx.llm.listProviders().find((provider) => provider.id === 'deepseek')
  // 未刷新过就没有目录；llm.json 不再提供静态模型入口。
  assert.deepEqual(deepseek?.models, [])
  harness.agent.send({ content: 'hi' })
  await harness.agent.whenIdle()
  assert.equal(harness.record.deriveMessages().at(-1)?.content, 'ok')
  await harness.dispose()
})
