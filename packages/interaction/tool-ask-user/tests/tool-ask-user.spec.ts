/**
 * ask_user 的契约测试：问题与选项透传、空回答、非法输入。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountAskUserTool } from '../src/index.ts'
import type { AskUserRequest } from '../src/index.ts'

/**
 * 挂载工具并返回执行器与请求记录。
 * @param answer - 固定的用户回答。
 * @returns context、执行器与请求列表。
 */
async function boot(answer = 'yes') {
  const requests: AskUserRequest[] = []
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountAskUserTool(ctx, {
    ask: (request) => {
      requests.push(request)
      return answer
    },
  })
  const run = async (input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name: 'ask_user', arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, run, requests }
}

test('1) 问题与选项透传给 ask，返回用户回答', async () => {
  const { ctx, run, requests } = await boot('yes')
  const result = await run({ question: 'Continue?', options: ['yes', 'no'] })
  assert.equal(result.isError, false)
  assert.equal(result.content, 'yes')
  assert.deepEqual(requests, [{ question: 'Continue?', options: ['yes', 'no'] }])
  await ctx.fiber.dispose()
})

test('2) 空回答返回占位文本', async () => {
  const { ctx, run } = await boot('   ')
  const result = await run({ question: 'Anything?' })
  assert.equal(result.content, '(empty answer)')
  await ctx.fiber.dispose()
})

test('3) 非法输入返回 isError', async () => {
  const { ctx, run } = await boot()
  assert.equal((await run({ question: '' })).isError, true)
  assert.equal((await run({ question: 'q', options: [1] })).isError, true)
  await ctx.fiber.dispose()
})
