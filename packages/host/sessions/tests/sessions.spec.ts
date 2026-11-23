/**
 * 会话宿主的契约测试：打开、切换、释放与并发切换。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Harness } from '@new-harness/base'
import { SessionHost } from '../src/index.ts'
import type { SessionTarget } from '../src/index.ts'

/**
 * 造一个最小 harness 记录。
 * @param sessionId - 会话 id。
 * @param disposed - 释放记录。
 * @returns 伪装成 Harness 的对象。
 */
function fake(sessionId: string, disposed: string[]): Harness {
  return {
    sessionId,
    async dispose() {
      disposed.push(sessionId)
    },
  } as unknown as Harness
}

test('1) 切换保留已打开会话，dispose 才释放', async () => {
  const disposed: string[] = []
  let count = 0
  const host = new SessionHost({
    async create(target) {
      count += 1
      return fake(target.sessionId ?? `new-${count}`, disposed)
    },
  })
  assert.equal(host.sessionId, undefined)
  const first = await host.switch('a')
  assert.equal(first.sessionId, 'a')
  assert.equal(host.active, first)
  const second = await host.switch('b')
  assert.equal(second.sessionId, 'b')
  assert.deepEqual(disposed, [])
  const again = await host.switch('a')
  assert.equal(again, first)
  assert.equal(count, 2)
  await host.dispose()
  assert.deepEqual(disposed, ['a', 'b'])
})

test('2) 初始 harness 不需要 create，新会话获得生成 id', async () => {
  const disposed: string[] = []
  let created = 0
  const initial = fake('initial', disposed)
  const host = new SessionHost({
    initial,
    async create(target) {
      created += 1
      return fake(target.sessionId ?? 'generated', disposed)
    },
  })
  assert.equal(host.sessionId, 'initial')
  const next = await host.switch()
  assert.equal(next.sessionId, 'generated')
  assert.equal(created, 1)
  assert.deepEqual(disposed, [])
  await host.dispose()
  assert.deepEqual(disposed, ['initial', 'generated'])
})

test('3) 切换目标可以携带 preset', async () => {
  const disposed: string[] = []
  const targets: SessionTarget[] = []
  const host = new SessionHost({
    async create(target) {
      targets.push(target)
      return fake(target.sessionId ?? 'new', disposed)
    },
  })
  await host.switch({ preset: 'reader' })
  assert.deepEqual(targets[0], { preset: 'reader' })
  await host.dispose()
})