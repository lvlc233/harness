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

test('2) 第一条 user 消息写入标题，显式标题不覆盖', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-title-'))
  const ctx = new Context()
  await ctx.use(RecordStore)
  const persistence = new SessionPersistence(ctx, { home })

  const auto = await persistence.open('auto')
  watchAutoTitle(ctx, { home, record: auto.record, persistence })
  auto.record.append('user/message', { content: 'Explain the build' })
  const deadline = Date.now() + 2000
  while ((await readSessionMeta(home, 'auto')).title !== 'Explain the build') {
    if (Date.now() > deadline) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal((await readSessionMeta(home, 'auto')).title, 'Explain the build')

  const explicit = await persistence.open('explicit')
  await persistence.setTitle('explicit', 'Manual')
  watchAutoTitle(ctx, { home, record: explicit.record, persistence })
  explicit.record.append('user/message', { content: 'other' })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal((await readSessionMeta(home, 'explicit')).title, 'Manual')
  await ctx.fiber.dispose()
})
