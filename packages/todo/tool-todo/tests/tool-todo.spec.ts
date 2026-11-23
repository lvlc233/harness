/**
 * 待办工具的契约测试：写入/读取、替换、空清单与非法输入。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountTodoTools } from '../src/index.ts'

/**
 * 挂载工具并返回执行器。
 * @returns context 与执行器。
 */
async function boot() {
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountTodoTools(ctx)
  const run = async (name: string, input: unknown = {}) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, run }
}

test('1) 写入后读取，状态有标记', async () => {
  const { ctx, run } = await boot()
  const written = await run('todo_write', {
    todos: [
      { content: 'read code', status: 'completed' },
      { content: 'write tests', status: 'in_progress' },
      { content: 'ship', status: 'pending' },
    ],
  })
  assert.equal(written.isError, false)
  assert.match(written.content, /\[x\] read code/)
  assert.match(written.content, /\[~\] write tests/)
  assert.match(written.content, /\[ \] ship/)

  const read = await run('todo_read')
  assert.equal(read.content, written.content)
  await ctx.fiber.dispose()
})

test('2) 写入空数组清空清单', async () => {
  const { ctx, run } = await boot()
  await run('todo_write', { todos: [{ content: 'x', status: 'pending' }] })
  const cleared = await run('todo_write', { todos: [] })
  assert.equal(cleared.content, '(empty todo list)')
  await ctx.fiber.dispose()
})

test('3) 非法状态或空内容返回 isError', async () => {
  const { ctx, run } = await boot()
  assert.equal((await run('todo_write', { todos: [{ content: '', status: 'pending' }] })).isError, true)
  assert.equal((await run('todo_write', { todos: [{ content: 'x', status: 'doing' }] })).isError, true)
  await ctx.fiber.dispose()
})

test('4) 超过 50 条返回 isError', async () => {
  const { ctx, run } = await boot()
  const todos = Array.from({ length: 51 }, (_item, index) => ({ content: `task ${index}`, status: 'pending' }))
  const result = await run('todo_write', { todos })
  assert.equal(result.isError, true)
  assert.match(result.content, /at most 50/)
  await ctx.fiber.dispose()
})
