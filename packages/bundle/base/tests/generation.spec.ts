/**
 * 生成参数的端到端契约：`llm.json` 的 provider 默认值由 `prepareCall()` 并入
 * 请求，`generation` 里的显式值覆盖它，`request/header` 记录生效后的值；
 * 会话恢复以当前配置面为准，不沿用旧 header。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '../src/index.ts'
import type { ChatRequest, ProviderFactory } from '@new-harness/llm'

/**
 * 建一个临时 cwd 与 home。
 * @returns 两个目录。
 */
async function dirs(): Promise<{ cwd: string; home: string }> {
  return {
    cwd: await mkdtemp(join(tmpdir(), 'harness-generation-cwd-')),
    home: await mkdtemp(join(tmpdir(), 'harness-generation-home-')),
  }
}

/**
 * 每次调用记录请求的 provider 工厂。
 * @param requests - 请求收集数组。
 * @returns 可注入 `createHarness` 的工厂。
 */
function capture(requests: ChatRequest[]): ProviderFactory {
  return () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
}

test('1) llm.json provider 默认值进入请求，generation 覆盖它，header 记录生效值', async () => {
  const { cwd, home } = await dirs()
  await writeFile(join(home, 'llm.json'), JSON.stringify({
    schemaVersion: 1,
    providers: { deepseek: { temperature: 0.2, maxTokens: 64 } },
  }), 'utf8')
  const requests: ChatRequest[] = []
  const harness = await createHarness({
    cwd,
    home,
    llmFactory: capture(requests),
    generation: { maxTokens: 128, reasoningEffort: 'high' },
  })

  harness.agent.send({ content: 'hi' })
  await harness.agent.whenIdle()

  const request = requests[0]
  assert.ok(request)
  // 显式 maxTokens 覆盖 llm.json 的 64；llm.json 的 temperature 在显式缺席时生效；
  // reasoningEffort 没有任何默认层，只能来自 generation。
  assert.equal(request.maxTokens, 128)
  assert.equal(request.temperature, 0.2)
  assert.equal(request.reasoningEffort, 'high')

  const header = harness.record.events().find((event) => event.type === 'request/header')
  const data = header?.data as Record<string, unknown> | undefined
  assert.equal(data?.step, 1)
  assert.equal(data?.provider, 'deepseek')
  assert.equal(data?.model, 'deepseek-chat')
  assert.equal(data?.maxTokens, 128)
  assert.equal(data?.temperature, 0.2)
  assert.equal(data?.reasoningEffort, 'high')
  await harness.dispose()
})

test('2) 没有 generation 时 llm.json 默认值全量生效；恢复会话以当前配置面为准', async () => {
  const { cwd, home } = await dirs()
  await writeFile(join(home, 'llm.json'), JSON.stringify({
    schemaVersion: 1,
    providers: { deepseek: { temperature: 0.2, maxTokens: 64 } },
  }), 'utf8')

  const firstRequests: ChatRequest[] = []
  const first = await createHarness({ cwd, home, llmFactory: capture(firstRequests) })
  first.agent.send({ content: 'first' })
  await first.agent.whenIdle()
  assert.equal(firstRequests[0]?.temperature, 0.2)
  assert.equal(firstRequests[0]?.maxTokens, 64)
  const firstSession = first.sessionId
  await first.dispose()

  const secondRequests: ChatRequest[] = []
  const second = await createHarness({
    cwd,
    home,
    resume: true,
    llmFactory: capture(secondRequests),
    generation: { temperature: 0.9 },
  })
  assert.equal(second.sessionId, firstSession)
  second.agent.send({ content: 'second' })
  await second.agent.whenIdle()

  // 当前配置面压过上一轮 header：temperature 用本次 generation，不再沿用 0.2。
  assert.equal(secondRequests[0]?.temperature, 0.9)
  assert.equal(secondRequests[0]?.maxTokens, 64)
  const headers = second.record.events().filter((event) => event.type === 'request/header')
  const latest = headers.at(-1)?.data as Record<string, unknown> | undefined
  assert.equal(latest?.temperature, 0.9)
  assert.equal(latest?.maxTokens, 64)
  await second.dispose()
})
