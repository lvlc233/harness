/**
 * 目标的契约测试：设置/状态、步骤更新、持久化、清理与非法输入。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { loadGoal, mountGoalTools } from '../src/index.ts'

/**
 * 挂载目标工具。
 * @returns context 与执行器。
 */
async function boot() {
  const home = await mkdtemp(join(tmpdir(), 'harness-goal-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountGoalTools(ctx, { home, now: () => 100 })
  const run = async (name: string, input: unknown = {}) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, home, run }
}

test('1) 设置目标、查看状态并持久化', async () => {
  const { ctx, home, run } = await boot()
  const set = await run('goal_set', { objective: 'Ship v1', steps: ['write', 'test'] })
  assert.equal(set.isError, false)
  assert.match(set.content, /Goal: Ship v1/)
  assert.match(set.content, /1\. \[ \] write/)
  const status = await run('goal_status')
  assert.match(status.content, /2\. \[ \] test/)
  const loaded = await loadGoal(home)
  assert.equal(loaded?.objective, 'Ship v1')
  assert.equal(loaded?.steps.length, 2)
  await ctx.fiber.dispose()
})

test('2) 标记步骤完成', async () => {
  const { ctx, run } = await boot()
  await run('goal_set', { objective: 'G', steps: ['a', 'b'] })
  const step = await run('goal_step', { index: 1 })
  assert.match(step.content, /1\. \[x\] a/)
  assert.match(step.content, /2\. \[ \] b/)
  assert.equal((await run('goal_step', { index: 9 })).isError, true)
  await ctx.fiber.dispose()
})

test('3) 清理与非法输入', async () => {
  const { ctx, run } = await boot()
  assert.equal((await run('goal_set', { objective: '  ' })).isError, true)
  assert.equal((await run('goal_step', { index: 1 })).isError, true)
  await run('goal_set', { objective: 'G', steps: ['a'] })
  assert.match((await run('goal_clear')).content, /cleared/)
  assert.equal((await run('goal_status')).content, '(no goal)')
  await ctx.fiber.dispose()
})
