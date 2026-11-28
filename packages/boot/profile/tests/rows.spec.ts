/**
 * 行挂载契约的测试：顺序、覆盖、清理与错误传播。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { applyRows } from '../src/index.ts'
import type { RowMount } from '../src/index.ts'

test('1) applyRows 按数组顺序挂载，后一行能看到前一行留下的状态', async () => {
  const ctx = new Context()
  const seen: string[] = []
  const state: { value?: string } = {}
  const rows: readonly RowMount<typeof state>[] = [
    {
      id: 'first',
      mount: (_ctx, input) => {
        seen.push('first')
        input.value = 'from-first'
      },
    },
    {
      id: 'second',
      mount: (_ctx, input) => {
        seen.push(`second:${input.value}`)
      },
    },
  ]
  await applyRows(ctx, rows, state)
  assert.deepEqual(seen, ['first', 'second:from-first'])
  await ctx.fiber.dispose()
})

test('2) mount 返回的清理函数随 context dispose 级联执行', async () => {
  const ctx = new Context()
  let live = 0
  await applyRows(ctx, [
    {
      id: 'live',
      mount: () => {
        live += 1
        return () => {
          live -= 1
        }
      },
    },
  ], undefined)
  assert.equal(live, 1)
  await ctx.fiber.dispose()
  assert.equal(live, 0)
})

test('3) 同 id 重复出现时只有最后一次声明被挂载', async () => {
  const ctx = new Context()
  const mounted: string[] = []
  const rows: readonly RowMount<undefined>[] = [
    { id: 'a', mount: () => { mounted.push('a') } },
    { id: 'b', mount: () => { mounted.push('b-early') } },
    { id: 'a', mount: () => { mounted.push('a-late') } },
  ]
  await applyRows(ctx, rows, undefined)
  // 覆盖后按第一次出现的位置执行；被覆盖的 b 仍是唯一声明。
  assert.deepEqual(mounted, ['a-late', 'b-early'])
  await ctx.fiber.dispose()
})

test('4) 同 id 覆盖时被覆盖行的清理函数不会注册', async () => {
  const ctx = new Context()
  const cleaned: string[] = []
  await applyRows(ctx, [
    { id: 'a', mount: () => () => { cleaned.push('early') } },
    { id: 'a', mount: () => () => { cleaned.push('late') } },
  ], undefined)
  await ctx.fiber.dispose()
  assert.deepEqual(cleaned, ['late'])
})

test('5) mount 抛错向上传播，已挂载的行仍随 context dispose 清理', async () => {
  const ctx = new Context()
  const cleaned: string[] = []
  await assert.rejects(
    () => applyRows(ctx, [
      { id: 'ok', mount: () => () => { cleaned.push('ok') } },
      {
        id: 'bad',
        mount: () => {
          throw new Error('mount failed')
        },
      },
    ], undefined),
    /mount failed/,
  )
  await ctx.fiber.dispose()
  assert.deepEqual(cleaned, ['ok'])
})
