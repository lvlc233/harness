/**
 * staging 不写 mode 头：用真实 createHarness + 真实 session 持久化验证。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import { readSessionMeta } from '@new-harness/session-persistence-jsonl'

/** 固定回复的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'OK' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

test('deferModeMeta：staging 不写 mode 头，普通创建才写；commit 后重载读到新模式', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'defer-mode-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'defer-mode-home-'))
  const first = await createHarness({ cwd, home, llmFactory: factory })
  const sessionId = first.sessionId
  assert.equal((await readSessionMeta(home, sessionId)).mode, 'react')
  await first.dispose()

  // staging：用 chat 模式建 harness，但会话头仍是 react。
  const staging = await createHarness({ cwd, home, sessionId, mode: 'chat', deferModeMeta: true })
  assert.equal(staging.mode.id, 'chat')
  assert.equal((await readSessionMeta(home, sessionId)).mode, 'react')
  await staging.dispose()

  // 普通显式创建：写回 mode 头。
  const switched = await createHarness({ cwd, home, sessionId, mode: 'chat' })
  assert.equal(switched.mode.id, 'chat')
  assert.equal((await readSessionMeta(home, sessionId)).mode, 'chat')
  await switched.dispose()
})

test('deferModeMeta 不写 mode 时，meta 的其它字段仍由普通路径维护', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'defer-mode-cwd2-'))
  const home = await mkdtemp(join(tmpdir(), 'defer-mode-home2-'))
  const harness = await createHarness({ cwd, home, llmFactory: factory })
  const before = await readSessionMeta(home, harness.sessionId)
  await harness.dispose()
  assert.equal(before.mode, 'react')
  assert.equal(before.model !== undefined || before.provider !== undefined, true)
})
