/**
 * 后台任务的契约测试：启动/输出、列表、kill 与审批拒绝。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'
import { mountJobTools } from '../src/index.ts'

/**
 * 挂载任务工具。
 * @param approve - 审批函数。
 * @returns context 与执行器。
 */
async function boot(approve: (request: { command: string }) => boolean = () => true) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-jobs-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalSubprocessProvider(ctx)
  mountJobTools(ctx, { cwd, approve, timeoutMs: 5000 })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, run }
}

/**
 * 等任务结束。
 * @param run - 执行器。
 * @param id - 任务 id。
 * @returns 最终输出。
 */
async function waitJob(run: (name: string, input: unknown) => Promise<{ content: string; isError?: boolean }>, id: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const output = await run('job_output', { id })
    if (!output.content.startsWith('running')) return output
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('job did not finish')
}

test('1) 启动任务并读取输出，列表包含它', async () => {
  const { ctx, run } = await boot()
  const started = await run('job_start', {
    command: 'node -e "console.log(\'first\'); setTimeout(() => console.log(\'second\'), 50)"',
  })
  assert.equal(started.isError, false)
  const info = JSON.parse(started.content) as { id: string }
  const output = await waitJob(run, info.id)
  assert.match(output.content, /exited/)
  assert.match(output.content, /first/)
  assert.match(output.content, /second/)
  const list = await run('job_list', {})
  assert.match(list.content, new RegExp(info.id))
  await ctx.fiber.dispose()
})

test('2) kill 正在运行的任务', async () => {
  const { ctx, run } = await boot()
  const started = await run('job_start', { command: 'node -e "setInterval(() => {}, 1000)"' })
  const info = JSON.parse(started.content) as { id: string }
  const killed = await run('job_kill', { id: info.id })
  assert.match(killed.content, /killed/)
  await ctx.fiber.dispose()
})

test('3) 审批拒绝时任务不启动', async () => {
  const { ctx, run } = await boot(() => false)
  const started = await run('job_start', { command: 'node -e "console.log(1)"' })
  assert.equal(started.isError, true)
  assert.match(started.content, /rejected/)
  await ctx.fiber.dispose()
})
