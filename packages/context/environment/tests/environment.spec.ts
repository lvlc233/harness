/**
 * 环境上下文的契约测试：系统前缀稳定，时间随本次请求传入。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { Context } from 'cordis'
import ContextRegistry from '@new-harness/context'
import type { AgentId } from '@new-harness/agent'
import type { RecordId } from '@new-harness/record'
import { mountEnvironmentContext } from '../src/index.ts'

/**
 * 挂载 context 与环境 hook。
 * @returns context 与 disposer。
 */
async function boot() {
  const ctx = new Context()
  await ctx.use(ContextRegistry)
  ctx.context.registerSection({ name: 'base', text: 'SYSTEM' })
  const now = new Date('2026-01-02T03:04:05Z')
  const off = mountEnvironmentContext(ctx, {
    cwd: 'C:\\work\\project',
    now: () => now,
    timeZone: 'UTC',
    platform: 'win32',
  })
  return { ctx, now, off }
}

test('1) 时钟变化只更新当次消息，系统前缀和原始问题保持不变', async () => {
  const { ctx, now } = await boot()
  const input = {
    agentId: brandString<AgentId>('a1'),
    recordId: brandString<RecordId>('r1'),
    messages: [{ role: 'user', content: 'time?' }] as const,
  }
  const first = ctx.context.assemble(input)
  now.setUTCSeconds(6)
  const second = ctx.context.assemble(input)
  assert.equal(first.system, second.system)
  assert.deepEqual(first.sections, second.sections)
  assert.equal(first.system, 'SYSTEM\n\nTime zone: UTC\nWorking directory: C:\\work\\project\nPlatform: win32')
  assert.equal(first.sections.at(-1)?.name, 'environment')
  assert.equal(first.sections.at(-1)?.order, 50)
  assert.match(first.injected[0]!, /Current time: .*2026.*3:04:05/)
  assert.match(second.injected[0]!, /Current time: .*2026.*3:04:06/)
  assert.deepEqual(second.messages, [{ role: 'user', content: second.injected[0] }, ...input.messages])
  await ctx.fiber.dispose()
})

test('2) disposer 移除 hook', async () => {
  const { ctx, off } = await boot()
  off()
  const assembly = ctx.context.assemble({
    agentId: brandString<AgentId>('a1'),
    recordId: brandString<RecordId>('r1'),
  })
  assert.equal(assembly.system, 'SYSTEM')
  assert.deepEqual(assembly.injected, [])
  await ctx.fiber.dispose()
})

test('3) 无效时间使组装失败', async () => {
  const { ctx, now } = await boot()
  now.setTime(Number.NaN)
  assert.throws(() => ctx.context.assemble({
    agentId: brandString<AgentId>('a1'),
    recordId: brandString<RecordId>('r1'),
  }), RangeError)
  await ctx.fiber.dispose()
})
