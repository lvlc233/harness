/**
 * SessionHost 的模式切换两阶段：create/commit/activate/dispose 的失败语义。
 *
 * 这里用最小 fake harness 只验证宿主编排；真实 harness 的 create/resume 由
 * 其它包的测试覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionHost } from '../src/index.ts'
import type { Harness } from '@new-harness/base'

/**
 * 造一个只满足 SessionHost 使用面的 fake harness。
 * @param sessionId - 会话 id。
 * @param mode - 模式 id。
 * @param events - 事件记录。
 * @param dispose - 可选的自定义 dispose。
 * @returns fake harness。
 */
function fakeHarness(
  sessionId: string,
  mode: string,
  events: string[],
  dispose?: () => Promise<void>,
): Harness {
  return {
    sessionId,
    mode: { id: mode },
    dispose: async () => {
      events.push(`dispose:${sessionId}`)
      await dispose?.()
    },
  } as unknown as Harness
}

test('create 失败：旧会话仍是 active 且可继续使用，旧 harness 不被释放', async () => {
  const events: string[] = []
  const existing = fakeHarness('s1', 'react', events)
  const host = new SessionHost({
    initial: existing,
    create: async () => {
      events.push('create:failed')
      throw new Error('create failed')
    },
  })
  await assert.rejects(() => host.switchMode('s1', 'chat'), /create failed/)
  assert.equal(host.active, existing)
  assert.equal(host.get('s1'), existing)
  assert.deepEqual(events, ['create:failed'])
})

test('commit 失败：staging 被释放，旧会话仍是 active', async () => {
  const events: string[] = []
  const existing = fakeHarness('s1', 'react', events)
  const staging = fakeHarness('s1', 'chat', events)
  const host = new SessionHost({
    initial: existing,
    create: async () => {
      events.push('create')
      return staging
    },
  })
  await assert.rejects(
    () => host.switchMode('s1', 'chat', { commit: async () => { events.push('commit:failed'); throw new Error('commit failed') } }),
    /commit failed/,
  )
  assert.equal(host.active, existing)
  assert.equal(host.get('s1'), existing)
  assert.deepEqual(events, ['create', 'commit:failed', 'dispose:s1'])
})

test('commit 成功后才激活；旧 harness 释放失败不回滚，新会话仍 active', async () => {
  const events: string[] = []
  const existing = fakeHarness('s1', 'react', events, async () => { throw new Error('dispose failed') })
  const staging = fakeHarness('s1', 'chat', events)
  const host = new SessionHost({
    initial: existing,
    create: async () => {
      events.push('create')
      return staging
    },
  })
  let activeDuringCommit: Harness | undefined
  await assert.rejects(
    () => host.switchMode('s1', 'chat', {
      commit: async (next) => {
        events.push('commit')
        activeDuringCommit = host.active
        assert.equal(next, staging)
      },
    }),
    /dispose failed/,
  )
  assert.equal(activeDuringCommit, existing, 'commit 阶段旧 harness 仍 active')
  assert.equal(host.active, staging, '释放旧 harness 失败后新 harness 仍是 active')
  assert.equal(host.get('s1'), staging)
  assert.deepEqual(events, ['create', 'commit', 'dispose:s1'])
})

test('同模式切换直接复用，不 create、不 commit', async () => {
  const events: string[] = []
  const existing = fakeHarness('s1', 'chat', events)
  let created = false
  const host = new SessionHost({
    initial: existing,
    create: async () => {
      created = true
      return existing
    },
  })
  const next = await host.switchMode('s1', 'chat', { commit: async () => { events.push('commit') } })
  assert.equal(next, existing)
  assert.equal(created, false)
  assert.deepEqual(events, [])
})
