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
const alphaDescriptor: LlmProviderDescriptor = { id: 'alpha', models: [{ id: 'alpha-one' }] }
const betaDescriptor: LlmProviderDescriptor = { id: 'beta', models: [{ id: 'beta-one' }] }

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

test('3) 合法配置解析出 baseURL、apiKeyEnv 与完整模型元数据', async () => {
  const home = await makeHome()
  await writeConfig(home, JSON.stringify({
    schemaVersion: 1,
    providers: {
      openai: {
        baseURL: 'https://proxy.example.test/v1',
        apiKeyEnv: 'PROXY_OPENAI_KEY',
        models: [{
          id: 'proxy-one',
          label: 'Proxy One',
          contextWindow: 32768,
          maxOutputTokens: 4096,
          reasoningEfforts: [{ id: 'low' }, { id: 'high', label: 'High' }],
          inputModalities: ['text', 'image'],
          systemPromptUpdate: 'leading',
        }],
      },
    },
  }))
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.warnings, [])
  assert.deepEqual(loaded.providers, {
    openai: {
      baseURL: 'https://proxy.example.test/v1',
      apiKeyEnv: 'PROXY_OPENAI_KEY',
      models: [{
        id: 'proxy-one',
        label: 'Proxy One',
        contextWindow: 32768,
        maxOutputTokens: 4096,
        reasoningEfforts: [{ id: 'low' }, { id: 'high', label: 'High' }],
        inputModalities: ['text', 'image'],
        systemPromptUpdate: 'leading',
      }],
    },
  })
})

test('4) 未知顶层、provider 与模型字段被忽略并留下路径 warning', async () => {
  const home = await makeHome()
  await writeConfig(home, JSON.stringify({
    schemaVersion: 1,
    extra: true,
    providers: {
      openai: { topP: 0.5, models: [{ id: 'm', topP: 1 }] },
    },
  }))
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, { openai: { models: [{ id: 'm' }] } })
  assert.deepEqual(loaded.warnings, [
    'llm.json: extra is an unknown top-level key and was ignored',
    'llm.json: providers.openai.topP is an unknown field and was ignored',
    'llm.json: providers.openai.models[0].topP is an unknown field and was ignored',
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

test('5) 非法模型条目整条丢弃，warning 精确到下标路径', async () => {
  const home = await makeHome()
  await writeConfig(home, JSON.stringify({
    schemaVersion: 1,
    providers: {
      openai: {
        models: [
          { id: 'keep-one' },
          { label: 'no id' },
          { id: 'bad-window', contextWindow: 0 },
          { id: 'bad-effort', reasoningEfforts: [{ id: 'high' }, { id: 'high' }] },
          { id: 'bad-modality', inputModalities: ['audio'] },
          { id: 'bad-update', systemPromptUpdate: 'after' },
        ],
      },
    },
  }))
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, { openai: { models: [{ id: 'keep-one' }] } })
  assert.deepEqual(loaded.warnings, [
    'llm.json: providers.openai.models[1].id must be a non-empty string',
    'llm.json: providers.openai.models[2].contextWindow must be a positive integer',
    'llm.json: providers.openai.models[3].reasoningEfforts[1].id "high" is duplicated',
    'llm.json: providers.openai.models[4].inputModalities[0] may only be "text" or "image"',
    'llm.json: providers.openai.models[5].systemPromptUpdate must be "in-history" or "leading"',
  ])
})

test('6) 坏 JSON 只留一条 warning，不抛出', async () => {
  const home = await makeHome()
  await writeConfig(home, '{ "schemaVersion": 1, ')
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, {})
  assert.equal(loaded.warnings.length, 1)
  assert.match(loaded.warnings[0]!, /^llm\.json: invalid JSON: /)
})

test('7) 顶层不是对象时返回空配置并警告', async () => {
  const home = await makeHome()
  await writeConfig(home, '[]')
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, {})
  assert.deepEqual(loaded.warnings, ['llm.json: top-level value must be an object'])
})

test('8) schemaVersion 不是 1 只告警，仍解析 providers', async () => {
  const home = await makeHome()
  await writeConfig(home, JSON.stringify({
    schemaVersion: 2,
    providers: { deepseek: { models: [{ id: 'deepseek-chat' }] } },
  }))
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers, { deepseek: { models: [{ id: 'deepseek-chat' }] } })
  assert.deepEqual(loaded.warnings, ['llm.json: schemaVersion must be 1 (got 2)'])
})

test('9) apply 让 configure 生效，坏配置只影响自己，未知 id 记 warning', async () => {
  const ctx = new Context()
  await ctx.use(LlmRegistry)
  ctx.llm.mountProvider(alphaDescriptor, build)
  ctx.llm.mountProvider(betaDescriptor, build)
  const warnings = applyProviderConfigs(ctx, {
    alpha: {
      baseURL: 'https://alpha.example.test/v1',
      apiKeyEnv: 'ALPHA_KEY',
      models: [{ id: 'alpha-one', label: 'Alpha One' }, { id: 'alpha-two' }],
    },
    beta: { models: [{ id: '' }] },
    ghost: { baseURL: 'https://ghost.example.test/v1' },
  })
  const providers = ctx.llm.listProviders()
  const alpha = providers.find((provider) => provider.id === 'alpha')
  const beta = providers.find((provider) => provider.id === 'beta')
  assert.equal(alpha?.configured, true)
  assert.deepEqual(alpha?.models, [{ id: 'alpha-one', label: 'Alpha One' }, { id: 'alpha-two' }])
  assert.equal(beta?.configured, false)
  assert.match(beta?.error ?? '', /^invalid provider config: /)
  assert.deepEqual(warnings, [
    'llm.json: provider "beta" config rejected: ' + (beta?.error ?? ''),
    'llm.json: unknown provider "ghost"',
  ])
  // alpha 的配置失败邻居不影响自己的可用性。
  assert.equal(ctx.llm.has({ provider: 'alpha', model: 'alpha-one' }), true)
  assert.equal(ctx.llm.has({ provider: 'beta', model: 'beta-one' }), false)
  await ctx.fiber.dispose()
})

test('10) createHarness 把 llm.json 诊断放上 llmWarnings，注入工厂仍可对话', async () => {
  const home = await makeHome()
  await writeConfig(home, JSON.stringify({
    schemaVersion: 1,
    providers: {
      deepseek: { models: [{ id: 'deepseek-chat', contextWindow: 1024 }] },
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
  assert.deepEqual(deepseek?.models, [{ id: 'deepseek-chat', contextWindow: 1024 }])
  harness.agent.send({ content: 'hi' })
  await harness.agent.whenIdle()
  assert.equal(harness.record.deriveMessages().at(-1)?.content, 'ok')
  await harness.dispose()
})
