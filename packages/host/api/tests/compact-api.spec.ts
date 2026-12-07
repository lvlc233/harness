/**
 * 手动压缩路由的契约测试：空闲时压缩、轮次进行中 409、没有容量时稳定错误码。
 *
 * harness 是真的（真实 record、真实 loop、脚本化 provider），HTTP 服务只负责把
 * `/api/compact` 的映射固定下来：状态码、`outcome`/`reason`、`code` 都不解析文本。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import { loadProfile } from '@new-harness/profile'
import { createHarnessApi } from '../src/index.ts'

/** 一次可手动结算的闸门。 */
function deferred(): { readonly promise: Promise<void>; resolve(): void } {
  let resolve!: () => void
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** 每次调用固定回一段文本的 provider。 */
const say = (text: string): ProviderFactory => () => ({
  async *stream() {
    yield { type: 'text-delta', text }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/** 装好的测试现场。 */
interface Site {
  readonly url: string
  readonly harness: Harness
  close(): Promise<void>
}

/**
 * 建一个 harness 与 API server。
 * @param home - harness home（调用方先写好 profile）。
 * @param factory - 脚本化 provider。
 * @returns 地址、harness 与关闭函数。
 */
async function boot(home: string, factory: ProviderFactory): Promise<Site> {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-compact-cwd-'))
  const profile = await loadProfile(home)
  const harness = await createHarness({ cwd, home, llmFactory: factory, profile })
  const api = createHarnessApi({ harness })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    harness,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.dispose()
    },
  }
}

/**
 * 写一个只覆盖 compaction 行的 profile。
 * @param home - harness home。
 * @param config - compaction 行的 config；`undefined` 表示不覆盖（用缺省 32000）。
 * @returns home 目录。
 */
async function writeProfile(home: string, config?: Readonly<Record<string, unknown>>): Promise<string> {
  await mkdir(join(home, 'profiles', 'default'), { recursive: true })
  await writeFile(
    join(home, 'profiles', 'default', 'profile.json'),
    JSON.stringify(config === undefined ? {} : { compose: [{ id: 'compaction', config }] }),
    'utf8',
  )
  return home
}

/**
 * 发一个 `POST /api/compact`。
 * @param site - 测试现场。
 * @returns 状态码与解析后的载荷。
 */
async function compact(site: Site): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const response = await fetch(`${site.url}/api/compact`, { method: 'POST' })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

test('1) 空闲且没有可压跨度：200 + nothing/nothing-to-compact，不写压缩事件', async () => {
  const home = await writeProfile(await mkdtemp(join(tmpdir(), 'harness-compact-home-')))
  const site = await boot(home, say('ok'))
  try {
    site.harness.agent.send({ content: 'hi' })
    await site.harness.agent.whenIdle()
    const result = await compact(site)
    assert.equal(result.status, 200)
    // 手动入口不受阈值门约束；一条轮的历史撑不起保留量，所以没有可替换的跨度。
    assert.deepEqual(result.body, { outcome: 'nothing', reason: 'nothing-to-compact' })
    assert.equal(
      site.harness.record.events().some((event) => event.type.startsWith('compaction/')),
      false,
    )
  } finally {
    await site.close()
  }
})

test('2) 轮次进行中：409 busy，不排队也不等空闲', async () => {
  const home = await writeProfile(await mkdtemp(join(tmpdir(), 'harness-compact-home-')))
  const gate = deferred()
  const site = await boot(home, () => ({
    async *stream() {
      await gate.promise
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  }))
  try {
    site.harness.agent.send({ content: 'hi' })
    const result = await compact(site)
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, { outcome: 'busy', reason: 'agent-not-idle' })
    assert.equal(
      site.harness.record.events().some((event) => event.type.startsWith('compaction/')),
      false,
    )
    gate.resolve()
    await site.harness.agent.whenIdle()
  } finally {
    await site.close()
  }
})

test('3) 没有容量：400 + 稳定错误码 NO_CAPACITY，文本只有一个来源', async () => {
  // 空 config 整行替换掉行的预算缺省：既没有窗口也没有预算，也没有摘要窗口。
  const home = await writeProfile(await mkdtemp(join(tmpdir(), 'harness-compact-home-')), {})
  const site = await boot(home, say('ok'))
  try {
    site.harness.agent.send({ content: 'hi' })
    await site.harness.agent.whenIdle()
    const result = await compact(site)
    assert.equal(result.status, 400)
    assert.equal(result.body.code, 'NO_CAPACITY')
    assert.match(String(result.body.error), /no summary send window/)
  } finally {
    await site.close()
  }
})
