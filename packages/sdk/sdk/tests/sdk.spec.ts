/**
 * SDK 的契约测试：run 返回最终文本、事件顺序、关闭与输入校验。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderFactory } from '@new-harness/llm'
import { createClient } from '../src/index.ts'
import type { SdkEvent } from '../src/index.ts'

/** 固定回一段文本的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'sdk ok' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/**
 * 建临时目录与客户端。
 * @param onEvent - 事件回调。
 * @returns 客户端。
 */
async function client(onEvent?: (event: SdkEvent) => void) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-sdk-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-sdk-home-'))
  return await createClient({ cwd, home, llmFactory: factory, ...(onEvent === undefined ? {} : { onEvent }) })
}

test('1) run 返回最终文本并发出 delta/done', async () => {
  const events: SdkEvent[] = []
  const sdk = await client((event) => events.push(event))
  assert.ok(sdk.sessionId.length > 0)
  const content = await sdk.run('hi')
  assert.equal(content, 'sdk ok')
  assert.ok(events.some((event) => event.type === 'delta' && event.text === 'sdk ok'))
  assert.ok(events.some((event) => event.type === 'done' && event.content === 'sdk ok'))
  await sdk.close()
})

test('2) 关闭后 run 报错，重复 close 幂等', async () => {
  const sdk = await client()
  await sdk.close()
  await sdk.close()
  await assert.rejects(() => sdk.run('hi'), /closed/)
})

test('3) 空输入报错', async () => {
  const sdk = await client()
  await assert.rejects(() => sdk.run('   '), /non-empty/)
  await sdk.close()
})
