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
import { ShellService } from '@new-harness/shell'
import { ApprovalService } from '@new-harness/approval'
import type { ShellRequest, ShellResult } from '@new-harness/shell'
import { LocalShellProvider } from '@new-harness/shell-local'
import { LocalSandboxProvider } from '@new-harness/sandbox-local'
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'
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
  new LocalSubprocessProvider(ctx)
  new LocalSandboxProvider(ctx, { root: cwd })
  new LocalShellProvider(ctx, { cwd })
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

class FakeShell extends ShellService {
  readonly requests: ShellRequest[] = []

  async run(request: ShellRequest): Promise<ShellResult> {
    this.requests.push(request)
    return { exitCode: 0, signal: null, output: 'virtual output', truncated: false, timedOut: false }
  }
}

test('5) 同一工具可以跑在假的 shell provider 上', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-shell-swap-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new FakeShell(ctx)
  mountShellTool(ctx, { cwd, approve: () => true })
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'run_command', arguments: JSON.stringify({ command: 'anything' }) },
  ])
  assert.equal(execution.results[0]?.isError, false)
  assert.match(execution.results[0]?.content ?? '', /virtual output/)
  await ctx.fiber.dispose()
})
class DenyApproval extends ApprovalService {
  async decide(): Promise<boolean> {
    return false
  }
}

test('6) 没有显式 approve 时消费 ctx.approval', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-shell-approval-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalSubprocessProvider(ctx)
  new LocalShellProvider(ctx, { cwd })
  new DenyApproval(ctx)
  mountShellTool(ctx, { cwd })
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'run_command', arguments: JSON.stringify({ command: 'echo nope' }) },
  ])
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /rejected/)
  await ctx.fiber.dispose()
})

test('7) 没有 approve 也没有 ctx.approval 时默认拒绝', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-shell-nogate-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalSubprocessProvider(ctx)
  new LocalShellProvider(ctx, { cwd })
  mountShellTool(ctx, { cwd })
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'run_command', arguments: JSON.stringify({ command: 'node -e "console.log(123)"' }) },
  ])
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /no approval provider mounted/)
  assert.doesNotMatch(execution.results[0]?.content ?? '', /exit 0/)
  await ctx.fiber.dispose()
})

test('8) 审批通过但没有 sandbox 时拒绝执行', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-shell-nosandbox-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalSubprocessProvider(ctx)
  new LocalShellProvider(ctx, { cwd })
  mountShellTool(ctx, { cwd, approve: () => true })
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'run_command', arguments: JSON.stringify({ command: 'node -e "console.log(1)"' }) },
  ])
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /no sandbox provider mounted/)
  await ctx.fiber.dispose()
})

test('9) 显式 timeoutMs 可以超过默认 120 秒，不被静默收窄', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-shell-timeout-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const shell = new FakeShell(ctx)
  mountShellTool(ctx, { cwd, approve: () => true, shell })
  const execution = await ctx.tools.execute([
    {
      callId: 'c1',
      name: 'run_command',
      arguments: JSON.stringify({ command: 'anything', timeoutMs: 300_000 }),
    },
  ])
  assert.equal(execution.results[0]?.isError, false)
  assert.equal(shell.requests[0]?.timeoutMs, 300_000)
  await ctx.fiber.dispose()
})