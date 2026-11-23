/**
 * 环境上下文的契约测试：hook 追加 system、固定时间/时区/目录、disposer。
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
  const off = mountEnvironmentContext(ctx, {
    cwd: 'C:\\work\\project',
    now: () => new Date('2026-01-02T03:04:05Z'),
    timeZone: 'UTC',
    platform: 'win32',
  })
  return { ctx, off }
}

test('1) 组装时追加时间、时区、目录与平台', async () => {
  const { ctx } = await boot()
  const assembly = ctx.context.assemble({
    agentId: brandString<AgentId>('a1'),
    recordId: brandString<RecordId>('r1'),
  })
  assert.match(assembly.system, /SYSTEM/)
  assert.match(assembly.system, /2026/)
  assert.match(assembly.system, /Time zone: UTC/)
  assert.match(assembly.system, /Working directory: C:\\work\\project/)
  assert.match(assembly.system, /Platform: win32/)
  assert.equal(assembly.sections.at(-1)?.name, 'environment')
  assert.equal(assembly.sections.at(-1)?.order, 50)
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
  await ctx.fiber.dispose()
})
