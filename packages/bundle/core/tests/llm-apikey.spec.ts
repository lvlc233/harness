/**
 * `apiKey` 配置面的契约：`llm.json` 解析、互斥、传给 provider 构建器，以及
 * 注册表视图里不出现密钥本身。
 *
 * 用例不联网：provider 用 `mountProvider()` 装一个只记录收到的配置的假构建器。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import LlmRegistry, { userMessage } from '@new-harness/llm'
import type { ChatRequest, LlmProvider, LlmProviderConfig, LlmProviderDescriptor } from '@new-harness/llm'
import { loadProviderConfig } from '../src/llm-config.ts'

/**
 * 建一个空的临时 home。
 * @returns 目录路径。
 */
async function makeHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'harness-llm-apikey-'))
}

/**
 * 在 home 下写 `llm.json`。
 * @param home - harness home。
 * @param config - 要写入的配置对象。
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

/** 只回一条固定文本的 provider。 */
const provider: LlmProvider = {
  async *stream() {
    yield { type: 'text-delta', text: 'ok' }
    yield { type: 'done', finishReason: 'stop' }
  },
}

test('1) llm.json 里的 apiKey 被解析成配置字段', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    providers: { deepseek: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'sk-from-file-123456' } },
  })
  const loaded = await loadProviderConfig(home)
  assert.equal(loaded.providers.deepseek?.apiKey, 'sk-from-file-123456')
  assert.equal(loaded.providers.deepseek?.apiKeyEnv, undefined)
  assert.deepEqual(loaded.warnings, [])
})

test('2) apiKey 与 apiKeyEnv 同时出现时整条 provider 配置作废并留 warning', async () => {
  const home = await makeHome()
  await writeConfig(home, {
    schemaVersion: 1,
    providers: { deepseek: { apiKey: 'sk-from-file-123456', apiKeyEnv: 'DEEPSEEK_API_KEY' } },
  })
  const loaded = await loadProviderConfig(home)
  assert.deepEqual(loaded.providers.deepseek, {})
  assert.equal(loaded.warnings.length, 1)
  assert.match(loaded.warnings[0] ?? '', /providers\.deepseek must not set both apiKey and apiKeyEnv/)
  // warning 文本里不能带出密钥本身。
  assert.ok(!loaded.warnings[0]?.includes('sk-from-file-123456'))
})

test('3) 空字符串 apiKey 被丢弃并留 warning，不带出任何值', async () => {
  const home = await makeHome()
  await writeConfig(home, { schemaVersion: 1, providers: { deepseek: { apiKey: '   ' } } })
  const loaded = await loadProviderConfig(home)
  assert.equal(loaded.providers.deepseek?.apiKey, undefined)
  assert.match(loaded.warnings[0] ?? '', /providers\.deepseek\.apiKey must be a non-empty string/)
})

test('4) 配置里的 apiKey 传给 provider 构建器，视图里不出现密钥', async () => {
  const ctx = await makeContext()
  const seen: LlmProviderConfig[] = []
  const descriptor: LlmProviderDescriptor = { id: 'fake', apiKeyEnv: ['FAKE_API_KEY'] }
  ctx.llm.mountProvider(descriptor, (input) => {
    seen.push(input.config)
    return provider
  })
  const info = ctx.llm.configure('fake', { apiKey: 'sk-explicit-123456' })
  assert.equal(info.configured, true)
  assert.ok(!JSON.stringify(info).includes('sk-explicit-123456'))
  assert.ok(!JSON.stringify(ctx.llm.listProviders()).includes('sk-explicit-123456'))

  const request: ChatRequest = { route: { provider: 'fake', model: 'm' }, messages: [userMessage('hi')] }
  const reply = await ctx.llm.call(request)
  assert.equal(reply.text, 'ok')
  assert.equal(seen[0]?.apiKey, 'sk-explicit-123456')
  await ctx.fiber.dispose()
})

test('5) 注册表拒绝同时带 apiKey 与 apiKeyEnv 的配置', async () => {
  const ctx = await makeContext()
  ctx.llm.mountProvider({ id: 'fake', apiKeyEnv: ['FAKE_API_KEY'] }, () => provider)
  const info = ctx.llm.configure('fake', { apiKey: 'sk-explicit-123456', apiKeyEnv: 'FAKE_API_KEY' })
  assert.equal(info.configured, false)
  assert.match(info.error ?? '', /apiKey and config\.apiKeyEnv are mutually exclusive/)
  assert.ok(!JSON.stringify(info).includes('sk-explicit-123456'))
  await ctx.fiber.dispose()
})
