/**
 * 文件观察策略的契约测试：未读、一致、过期与忘记。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { FsObservationPolicy } from '../src/index.ts'

test('1) unread / ok / stale / forget', async () => {
  const ctx = new Context()
  const policy = new FsObservationPolicy(ctx)
  assert.equal(policy.checkWrite('/a', undefined), 'ok')
  assert.equal(policy.checkWrite('/a', { mtimeMs: 1, size: 2 }), 'unread')
  policy.recordRead('/a', { mtimeMs: 1, size: 2 })
  assert.equal(policy.checkWrite('/a', { mtimeMs: 1, size: 2 }), 'ok')
  assert.equal(policy.checkWrite('/a', { mtimeMs: 2, size: 2 }), 'stale')
  policy.forget('/a')
  assert.equal(policy.checkWrite('/a', { mtimeMs: 1, size: 2 }), 'unread')
  await ctx.fiber.dispose()
})
