/**
 * 反馈的契约测试：追加/读取、缺失、坏行、工具与非法评分。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { appendFeedback, feedbackFile, mountFeedbackTool, readFeedback } from '../src/index.ts'

test('1) 追加与读取，缺失时为空', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-feedback-'))
  assert.deepEqual(await readFeedback(home), [])
  await appendFeedback(home, 'first', { now: () => 1, sessionId: 's1' })
  await appendFeedback(home, 'second', { now: () => 2 })
  const entries = await readFeedback(home)
  assert.deepEqual(entries, [
    { at: 1, sessionId: 's1', message: 'first' },
    { at: 2, message: 'second' },
  ])
})

test('2) 空消息报错，坏行被跳过', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-feedback-'))
  await assert.rejects(() => appendFeedback(home, '   '), /non-empty/)
  await appendFeedback(home, 'ok', { now: () => 1 })
  await appendFile(feedbackFile(home), '{broken\n', 'utf8')
  assert.deepEqual((await readFeedback(home)).map((entry) => entry.message), ['ok'])
})

test('3) 工具写入反馈并校验评分', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-feedback-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountFeedbackTool(ctx, { home, sessionId: 's1', now: () => 42 })
  const run = async (input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name: 'feedback', arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  const result = await run({ message: 'nice', rating: 5 })
  assert.equal(result.isError, false)
  assert.match(result.content, /feedback recorded/)
  const text = await readFile(feedbackFile(home), 'utf8')
  assert.match(text, /"message":"nice"/)
  assert.match(text, /"rating":5/)
  assert.equal((await run({ message: 'x', rating: 9 })).isError, true)
  await ctx.fiber.dispose()
})
