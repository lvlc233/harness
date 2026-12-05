/**
 * 跨进程耐久性契约（真实子进程 + 真实 shell）：
 *
 * - 两个进程同时 start 同一个 pending 任务时只有一个 attempt 成功，journal 行行
 *   可解析、不交错（journal 跨进程锁 + 写前合并磁盘快照）；
 * - 同一个 home 还有活进程时，新进程不会把它的 running 误判成 interrupted
 *   （存活标记）；
 * - 那个进程消失之后，新进程才按「重启」处理：interrupted、写明原因、不重跑。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountJobTools } from '@new-harness/jobs'
import { LocalSandboxProvider } from '@new-harness/sandbox-local'
import { LocalShellProvider } from '@new-harness/shell-local'
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'
import { mountTaskTools, readTaskJournal, taskJournalPath } from '../src/index.ts'
import type { TaskRecord, TaskService } from '../src/index.ts'

/** 父进程里装好真实 shell/jobs/tasks 的应用。 */
interface App {
  readonly ctx: Context
  readonly tasks: TaskService
  readonly dispose: () => Promise<void>
}

/**
 * 起一个真实 provider 的应用。
 * @param home - 共享的 home。
 * @returns 应用。
 */
async function boot(home: string): Promise<App> {
  const cwd = await mkdtemp(join(tmpdir(), 'tasks-durable-cwd-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalSubprocessProvider(ctx)
  new LocalSandboxProvider(ctx, { root: cwd })
  new LocalShellProvider(ctx, { cwd })
  mountJobTools(ctx, { cwd, approve: () => true })
  const disposeTasks = await mountTaskTools(ctx, { home, cwd })
  return {
    ctx,
    tasks: ctx.tasks,
    dispose: async () => {
      disposeTasks()
      await ctx.fiber.dispose()
    },
  }
}

/** 一段会立刻成功的 shell 指令。 */
const SUCCESS = 'node -e "process.stdout.write(\'race-done\')"'

/** 一段跑得够久、但在夹具进程消失后能自己退出的指令（避免测试留下长命孤儿进程）。 */
const LONG = 'node -e "setTimeout(() => {}, 8000)"'

/** 测试目录与 tsx 入口。 */
const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..', '..')
const childFile = join(here, 'journal-child.ts')
const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')

/** 一个测试子进程的可观察面。 */
interface ChildRun {
  /** 子进程 pid。 */
  readonly pid: number
  /** 到目前为止的 stdout。 */
  readonly stdout: () => string
  /** 到目前为止的 stderr。 */
  readonly stderr: () => string
  /** 退出码。 */
  readonly exited: Promise<number>
  /** 让 `run` 夹具立刻退出（不跑 dispose），模拟进程消失。 */
  crash: () => void
  /** 结束整棵进程树（兜底清理）。 */
  killTree: () => void
}

/**
 * 启动一个夹具子进程。
 * @param args - 模式与参数。
 * @returns 可观察的子进程。
 */
function spawnChild(args: readonly string[]): ChildRun {
  const child: ChildProcess = spawn(process.execPath, [tsxCli, childFile, ...args], {
    cwd: repoRoot,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8')
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    err += chunk.toString('utf8')
  })
  const exited = new Promise<number>((resolveExit, rejectExit) => {
    child.on('error', rejectExit)
    child.on('exit', (code) => resolveExit(code ?? -1))
  })
  return {
    pid: child.pid ?? -1,
    stdout: () => out,
    stderr: () => err,
    exited,
    crash: () => {
      child.stdin?.write('crash\n')
    },
    killTree: () => {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      } else {
        child.kill('SIGKILL')
      }
    },
  }
}

/**
 * 等子进程输出里出现某个片段。
 * @param child - 子进程。
 * @param needle - 片段。
 * @param label - 超时信息。
 * @returns 无。
 */
async function waitForOutput(child: ChildRun, needle: string, label: string): Promise<void> {
  const deadline = Date.now() + 20_000
  for (;;) {
    if (child.stdout().includes(needle)) return
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}: ${child.stdout()}${child.stderr()}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
  }
}

/**
 * 读 journal 的全部行。
 * @param home - home。
 * @returns 解析后的行。
 */
async function journalEntries(home: string): Promise<Array<{ type: string; task: TaskRecord }>> {
  const text = await readFile(taskJournalPath(home), 'utf8')
  return text.split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { type: string; task: TaskRecord })
}

test('1) 两个进程同时 start 同一个任务：只有一个 attempt，journal 不交错', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tasks-multiproc-'))
  try {
    const app = await boot(home)
    const created = await app.tasks.create({ title: 'race', instruction: SUCCESS })
    await app.dispose()

    const left = spawnChild(['race', home, created.id])
    const right = spawnChild(['race', home, created.id])
    const [leftCode, rightCode] = await Promise.all([left.exited, right.exited])
    assert.deepEqual(
      [leftCode, rightCode].sort(),
      [0, 3],
      `expected exactly one start; codes ${leftCode}/${rightCode}; ${left.stdout()}${right.stdout()}${left.stderr()}${right.stderr()}`,
    )

    const entries = await journalEntries(home)
    assert.equal(entries.filter((entry) => entry.type === 'task/started').length, 1, '同一个 pending 任务只能有一个 attempt')
    const snapshot = await readTaskJournal(home)
    const task = snapshot.tasks.find((candidate) => candidate.id === created.id)
    assert.ok(task)
    assert.equal(task.status, 'completed')
    assert.equal(task.attempts, 1)
    assert.equal(task.history.length, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('2) 活进程的 running 不误判；进程消失后才按重启中断', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tasks-peer-'))
  try {
    const first = await boot(home)
    const created = await first.tasks.create({ title: 'long running', instruction: LONG })
    await first.dispose()

    // 子进程真的把任务跑起来（写 running 快照 + 存活标记），然后停在那里。
    const peer = spawnChild(['run', home, created.id])
    await waitForOutput(peer, 'task:', 'peer task start')

    const second = await boot(home)
    try {
      const running = await second.tasks.get(created.id)
      assert.equal(running?.status, 'running', '同 home 还有活进程时不能把它的 attempt 标成 interrupted')
      assert.equal(running?.error, undefined)
      assert.equal(running?.attempts, 1)
    } finally {
      peer.crash()
      await peer.exited
      await second.dispose()
    }

    // 活进程消失后再起一个进程：这次才按重启处理。
    const probe = spawnChild(['probe', home, created.id])
    assert.equal(await probe.exited, 0, probe.stderr())
    assert.match(probe.stdout(), /status:interrupted/)
    assert.match(probe.stdout(), /error:process restarted/)
    const task = (await readTaskJournal(home)).tasks.find((candidate) => candidate.id === created.id)
    assert.equal(task?.status, 'interrupted')
    assert.equal(task?.history[0]?.status, 'interrupted')
    assert.equal(task?.attempts, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
