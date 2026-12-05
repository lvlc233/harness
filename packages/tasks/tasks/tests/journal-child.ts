/**
 * 测试用子进程：真实 shell 任务的跨进程夹具（由 `durability.spec.ts` 通过 tsx 启动）。
 *
 * 用法：
 * - `run <home> <taskId>`：挂载真实 jobs/shell 后 start 指定 pending 任务，打印
 *   `task:<id>` 后保持存活，等父进程结束它（模拟进程崩溃）。
 * - `probe <home> <taskId>`：只挂载任务库（不执行任务），打印 `status:<status>` 与
 *   `error:<error>` 后退出。
 * - `race <home> <taskId>`：并发 start 同一个 pending 任务；成功打印 `started` 并等
 *   结算，另一个进程打印 `rejected:<message>` 并以退出码 3 结束。
 */

import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountJobTools } from '@new-harness/jobs'
import { LocalSandboxProvider } from '@new-harness/sandbox-local'
import { LocalShellProvider } from '@new-harness/shell-local'
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'
import { mountTaskTools } from '../src/index.ts'
import type { TaskService } from '../src/index.ts'

/** 子进程夹具装好的应用。 */
interface ChildApp {
  readonly ctx: Context
  readonly cwd: string
  readonly tasks: TaskService
  readonly dispose: () => Promise<void>
}

/**
 * 起一个真实 provider 的应用。
 * @param home - 与父进程共享的 home。
 * @param withJobs - 是否需要真实 jobs/shell（`probe` 只读时传 false）。
 * @returns 应用。
 */
async function boot(home: string, withJobs: boolean): Promise<ChildApp> {
  const cwd = await mkdtemp(join(tmpdir(), 'tasks-child-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  if (withJobs) {
    new LocalSubprocessProvider(ctx)
    new LocalSandboxProvider(ctx, { root: cwd })
    new LocalShellProvider(ctx, { cwd })
    mountJobTools(ctx, { cwd, approve: () => true })
  }
  const disposeTasks = await mountTaskTools(ctx, { home, cwd })
  return {
    ctx,
    cwd,
    tasks: ctx.tasks,
    dispose: async () => {
      disposeTasks()
      await ctx.fiber.dispose()
    },
  }
}

/**
 * 轮询直到任务离开 running/pending。
 * @param tasks - 任务服务。
 * @param id - 任务 id。
 * @returns 终态任务状态。
 */
async function waitTerminal(tasks: TaskService, id: string): Promise<string> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const task = await tasks.get(id)
    if (task !== undefined && task.status !== 'running' && task.status !== 'pending') return task.status
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`task ${id} did not settle`)
}

const [mode, home, taskId] = process.argv.slice(2)
if (mode === undefined || home === undefined) process.exit(2)

if (mode === 'probe') {
  if (taskId === undefined) process.exit(2)
  const app = await boot(home, false)
  const task = await app.tasks.get(taskId)
  process.stdout.write(`status:${task?.status ?? 'missing'}\nerror:${task?.error ?? ''}\n`)
  await app.dispose()
} else if (mode === 'race') {
  if (taskId === undefined) process.exit(2)
  const app = await boot(home, true)
  try {
    await app.tasks.start(taskId)
    const status = await waitTerminal(app.tasks, taskId)
    process.stdout.write(`started:${status}\n`)
    process.exitCode = 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // 两种「没抢到」：状态已经是 running，或 job 起来后发现状态被别的进程改掉。
    if (/only pending tasks can start|before the attempt was recorded/.test(message)) {
      process.stdout.write(`rejected:${message}\n`)
      process.exitCode = 3
    } else {
      process.stderr.write(`${message}\n`)
      process.exitCode = 4
    }
  } finally {
    await app.dispose()
  }
} else if (mode === 'run') {
  if (taskId === undefined) process.exit(2)
  const app = await boot(home, true)
  await app.tasks.start(taskId)
  process.stdout.write(`task:${taskId}\n`)
  // 父进程发一行 stdin 就立刻退出、不跑 dispose：模拟一次没有优雅退出的进程消失。
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', () => {
    process.exit(0)
  })
  process.stdin.resume()
  setInterval(() => {}, 1_000)
} else {
  process.exit(2)
}
