/**
 * headless 的契约测试：一次性运行返回文本、会话落盘、空输入。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderFactory } from '@new-harness/llm'
import { runOnce } from '../src/index.ts'

/** 固定回一段文本的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'headless ok' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

test('1) 跑一轮并返回文本与会话 id', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-headless-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-headless-home-'))
  const result = await runOnce('hi', { cwd, home, llmFactory: factory })
  assert.equal(result.text, 'headless ok')
  assert.ok(result.sessionId.length > 0)
  const files = await readdir(join(home, 'sessions'))
  assert.ok(files.includes(`${result.sessionId}.jsonl`))
})

test('2) 空输入报错', async () => {
  await assert.rejects(() => runOnce('  '), /non-empty/)
})
