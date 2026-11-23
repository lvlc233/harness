/**
 * shell 工具的契约测试：审批通过/拒绝、退出码与输出。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountShellTool } from '../src/index.ts'

/**
 * 在临时目录上挂载 shell 工具。
 * @param approve - 审批函数。
 * @returns context 与执行器。
 */
async function boot(approve?: (request: { command: string }) => boolean) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-shell-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountShellTool(ctx, { cwd, ...(approve === undefined ? {} : { approve }) })
  const run = async (command: string) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name: 'run_command', arguments: JSON.stringify({ command }) },
    ])
    return execution.results[0]!
  }
  return { ctx, run }
}

test('1) 审批通过后执行命令并返回输出', async () => {
  const { ctx, run } = await boot(() => true)
  const result = await run('node -e "console.log(\'ok\')"')
  assert.equal(result.isError, false)
  assert.match(result.content, /exit 0/)
  assert.match(result.content, /ok/)
  await ctx.fiber.dispose()
})

test('2) 审批拒绝时不执行', async () => {
  const { ctx, run } = await boot(() => false)
  const result = await run('node -e "console.log(\'should not run\')"')
  assert.equal(result.isError, true)
  assert.match(result.content, /command rejected/)
  assert.doesNotMatch(result.content, /exit 0/)
  await ctx.fiber.dispose()
})

test('3) 非零退出码作为 isError，输出仍保留', async () => {
  const { ctx, run } = await boot(() => true)
  const result = await run('node -e "console.error(\'bad\'); process.exit(3)"')
  assert.equal(result.isError, true)
  assert.match(result.content, /exit 3/)
  assert.match(result.content, /bad/)
  await ctx.fiber.dispose()
})

test('4) 非法输入返回 isError', async () => {
  const { ctx } = await boot(() => true)
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'run_command', arguments: JSON.stringify({ command: '' }) },
  ])
  assert.equal(execution.results[0]?.isError, true)
  await ctx.fiber.dispose()
})
