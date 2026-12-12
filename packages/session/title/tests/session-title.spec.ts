/**
 * 会话标题的契约测试：派生、自动写入、显式标题不被覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import RecordStore from '@new-harness/record'
import SessionPersistence, { readSessionMeta } from '@new-harness/session-persistence-jsonl'
import { deriveTitle, watchAutoTitle } from '../src/index.ts'

test('1) 派生标题：压行、截断、空输入', () => {
  assert.equal(deriveTitle('  hello\nworld  '), 'hello world')
  assert.equal(deriveTitle('', 10), '')
  assert.equal(deriveTitle('a'.repeat(20), 10), `${'a'.repeat(10)}…`)
})

test('2) 第一条 user 消息写入标题，显式标题不覆盖', { timeout: 5000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-title-'))
  const ctx = new Context()
  await ctx.use(RecordStore)
  const persistence = new SessionPersistence(ctx, { home })

  const auto = await persistence.open('auto')
  // 等 onSettled，而不是轮询侧车文件：写入完成时回调一定已经触发，测试不再
  // 受并行负载下“2 秒还没等到”的影响；5s 只是兜住“回调根本没来”的错误。
  const autoWritten = new Promise<string | undefined>((resolve) => {
    watchAutoTitle(ctx, { home, record: auto.record, persistence, onSettled: resolve, onError: () => {} })
  })
  await auto.record.append('user/message', { content: 'Explain the build' })
  assert.equal(await autoWritten, 'Explain the build')
  assert.equal((await readSessionMeta(home, 'auto')).title, 'Explain the build')

  const explicit = await persistence.open('explicit')
  await persistence.setTitle('explicit', 'Manual')
  const explicitSettled = new Promise<string | undefined>((resolve) => {
    watchAutoTitle(ctx, { home, record: explicit.record, persistence, onSettled: resolve, onError: () => {} })
  })
  await explicit.record.append('user/message', { content: 'other' })
  // 已有标题时处理完回调 undefined，侧车保持手工标题。
  assert.equal(await explicitSettled, undefined)
  assert.equal((await readSessionMeta(home, 'explicit')).title, 'Manual')
  await ctx.fiber.dispose()
})
