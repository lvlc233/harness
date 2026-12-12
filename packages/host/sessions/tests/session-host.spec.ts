/**
 * SessionHost 的模式切换两阶段：staging 不写头、commit 原子、activate、dispose
 * best-effort。这里用最小 fake harness 只验证宿主编排。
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
 * @param dispose - 自定义 dispose。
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
    // 写权交接的观察面：回滚时 staging 必须先把会话交回旧 harness，再被释放。
    ctx: {
      sessionPersistence: {
        handOver: async (id: string) => {
          events.push(`handover:${id}`)
        },
      },
    },
    dispose: async () => {
      events.push(`dispose:${sessionId}`)
      await dispose?.()
    },
  } as unknown as Harness
}

test('create 失败：旧会话仍是 active、旧 harness 不被释放', async () => {
  const events: string[] = []
  const existing = fakeHarness('s1', 'react', events)
  const host = new SessionHost({
    initial: existing,
    create: async (target) => {
      events.push(`create:${target.mode}:${target.deferModeMeta === true}`)
      throw new Error('create failed')
    },
  })
  await assert.rejects(() => host.switchMode('s1', 'chat'), /create failed/)
  assert.equal(host.active, existing)
  assert.equal(host.get('s1'), existing)
  assert.deepEqual(events, ['create:chat:true'])
})

test('commit 失败：staging 被释放，旧会话 active 与表项都不变', async () => {
  const events: string[] = []
  const existing = fakeHarness('s1', 'react', events)
  const staging = fakeHarness('s1', 'chat', events)
  const host = new SessionHost({
    initial: existing,
    create: async (target) => {
      events.push(`create:${target.deferModeMeta === true}`)
      return staging
    },
  })
  await assert.rejects(
    () => host.switchMode('s1', 'chat', { commit: async () => { events.push('commit:failed'); throw new Error('commit failed') } }),
    /commit failed/,
  )
  assert.equal(host.active, existing)
  assert.equal(host.get('s1'), existing)
  // 回滚顺序：先交回写权，再释放 staging。
  assert.deepEqual(events, ['create:true', 'commit:failed', 'handover:s1', 'dispose:s1'])
})

test('commit 阶段旧 harness 仍 active；激活后 dispose 失败不影响切换结果', async () => {
  const events: string[] = []
  const errors: unknown[] = []
  const existing = fakeHarness('s1', 'react', events, async () => { throw new Error('dispose failed') })
  const staging = fakeHarness('s1', 'chat', events)
  const host = new SessionHost({ initial: existing, create: async () => staging })
  let activeDuringCommit: Harness | undefined
  const next = await host.switchMode('s1', 'chat', {
    commit: async (candidate) => {
      events.push('commit')
      activeDuringCommit = host.active
      assert.equal(candidate, staging)
      assert.equal(host.get('s1'), existing)
    },
    onDisposeError: (error) => { errors.push(error) },
  })
  assert.equal(next, staging)
  assert.equal(activeDuringCommit, existing, 'commit 阶段旧 harness 仍 active')
  assert.equal(host.active, staging, 'dispose 失败后新 harness 仍是 active')
  assert.equal(host.get('s1'), staging)
  assert.equal(errors.length, 1)
  assert.match(String(errors[0]), /dispose failed/)
  assert.deepEqual(events, ['commit', 'dispose:s1'])
})

test('同模式切换复用 harness，但仍提交元数据（pin 落盘）', async () => {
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
  const next = await host.switchMode('s1', 'chat', { commit: async (candidate) => { events.push(`commit:${candidate === existing ? 'existing' : 'other'}`) } })
  assert.equal(next, existing)
  assert.equal(created, false, '同模式不重建 harness')
  assert.equal(host.active, existing)
  assert.deepEqual(events, ['commit:existing'], '同模式也要跑 commit，否则 pin 永远不落盘')
})

test('同模式 commit 失败：错误抛出、active 不变、不 dispose 任何 harness', async () => {
  const events: string[] = []
  const existing = fakeHarness('s1', 'chat', events)
  const host = new SessionHost({ initial: existing, create: async () => existing })
  await assert.rejects(
    () => host.switchMode('s1', 'chat', { commit: async () => { throw new Error('pin write failed') } }),
    /pin write failed/,
  )
  assert.equal(host.active, existing)
  assert.equal(host.get('s1'), existing)
  assert.deepEqual(events, [], '同模式没有 staging 可释放，也不碰旧 harness')
})
