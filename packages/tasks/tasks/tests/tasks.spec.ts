/**
 * 持久任务库的契约测试（真实 shell 经 ctx.jobs 执行）：
 *
 * - create → start → completed，journal 行齐全，结果摘要回写；
 * - 失败 → retry 产生新 attempt，旧记录保留；
 * - 重启（同一 home 的新服务）把 running 标成 interrupted，不自动重跑；
 * - pending/running 的 cancel、dispose 时 running 任务的 interrupted；
 * - 非法状态转换、owner 隔离、坏 journal 行报错；
 * - 工具层 task_create/task_list/task_start 端到端。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountJobTools } from '@new-harness/jobs'
import { LocalSandboxProvider } from '@new-harness/sandbox-local'
import { LocalShellProvider } from '@new-harness/shell-local'
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'
import { mountTaskTools, readTaskJournal, taskJournalPath } from '../src/index.ts'
import type { TaskRecord } from '../src/index.ts'

/** 一个装好真实 shell/jobs/tasks 的测试应用。 */
interface App {
  readonly ctx: Context
  readonly home: string
  readonly cwd: string
  readonly tasks: import('../src/index.ts').TaskService
  readonly cleanup: () => Promise<void>
}

/**
 * 起一个真实 provider 的应用。
 * @param home - 可复用已有 home（模拟重启）。
 * @param extra - 传给 `mountTaskTools` 的审批选项。
 * @returns 应用。
 */
async function boot(
  home?: string,
  extra?: { readonly approve?: (request: { readonly command: string; readonly cwd: string }) => boolean | Promise<boolean> },
): Promise<App> {
  const cwd = await mkdtemp(join(tmpdir(), 'tasks-cwd-'))
  const actualHome = home ?? await mkdtemp(join(tmpdir(), 'tasks-home-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalSubprocessProvider(ctx)
  new LocalSandboxProvider(ctx, { root: cwd })
  new LocalShellProvider(ctx, { cwd })
  mountJobTools(ctx, { cwd })
  const disposeTasks = await mountTaskTools(ctx, {
    home: actualHome,
    cwd,
    ...(extra?.approve === undefined ? {} : { approve: extra.approve }),
  })
  return {
    ctx,
    home: actualHome,
    cwd,
    tasks: ctx.tasks,
    cleanup: async () => {
      disposeTasks()
      await ctx.fiber.dispose()
      await rm(cwd, { recursive: true, force: true })
      await rm(actualHome, { recursive: true, force: true })
    },
  }
}

/**
 * 轮询直到条件返回真值。
 * @param probe - 返回值；继续等待直到返回非 undefined。
 * @param label - 超时信息。
 * @param timeoutMs - 上限。
 * @returns probe 的真值结果。
 */
async function waitFor<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  label: string,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** 一段会立刻成功的 shell 指令。 */
const SUCCESS = 'node -e "process.stdout.write(\'task-done\')"'

/** 一段跑很久、等取消的指令。 */
const LONG = 'node -e "setTimeout(() => {}, 60000)"'

/**
 * 读 journal 的事件类型序列。
 * @param home - home。
 * @returns 事件类型数组。
 */
async function journalTypes(home: string): Promise<string[]> {
  const text = await readFile(taskJournalPath(home), 'utf8')
  return text.split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => (JSON.parse(line) as { type: string }).type)
}

/**
 * 等一个任务到达终态。
 * @param tasks - 任务服务。
 * @param id - 任务 id。
 * @returns 终态任务。
 */
async function waitSettled(tasks: App['tasks'], id: string, owner?: string): Promise<TaskRecord> {
  return await waitFor(async () => {
    const task = await tasks.get(id, owner)
    return task !== undefined && task.status !== 'running' && task.status !== 'pending' ? task : undefined
  }, `task ${id} to settle`)
}

test('1) create → start → completed：真实 shell 走 jobs，结果与 journal 都对', async () => {
  const app = await boot()
  try {
    const created = await app.tasks.create({ title: 'say done', instruction: SUCCESS })
    assert.equal(created.status, 'pending')
    assert.equal(created.attempts, 0)
    assert.deepEqual(created.history, [])

    const started = await app.tasks.start(created.id)
    assert.equal(started.status, 'running')
    assert.equal(started.attempts, 1)
    assert.equal(started.history.length, 1)
    assert.equal(started.history[0]?.status, 'running')
    assert.match(started.history[0]?.jobId ?? '', /^shell-/)
    const jobs = app.ctx.jobs.list()
    assert.equal(jobs.some((job) => job.id === started.jobId), true)

    const finished = await waitSettled(app.tasks, created.id)
    assert.equal(finished.status, 'completed')
    assert.match(finished.result ?? '', /task-done/)
    assert.equal(finished.error, undefined)
    assert.equal(finished.history[0]?.status, 'completed')
    assert.equal(typeof finished.history[0]?.endedAt, 'number')

    assert.deepEqual(await journalTypes(app.home), ['task/created', 'task/started', 'task/finished'])
    const snapshot = await readTaskJournal(app.home)
    assert.equal(snapshot.tasks[0]?.status, 'completed')
  } finally {
    await app.cleanup()
  }
})

test('2) 失败 → retry：attempts+1，旧 attempt 保留', async () => {
  const app = await boot()
  try {
    // 第一次退出 1，第二次成功；用 cwd 里的计数文件切换行为。
    await writeFile(join(app.cwd, 'n.txt'), '1', 'utf8')
    const instruction = 'node -e "const fs=require(\'fs\');const n=fs.readFileSync(\'n.txt\',\'utf8\');fs.writeFileSync(\'n.txt\',\'2\');process.exit(n===\'1\'?1:0)"'
    const created = await app.tasks.create({ title: 'flaky', instruction })
    await app.tasks.start(created.id)
    const failed = await waitSettled(app.tasks, created.id)
    assert.equal(failed.status, 'failed')
    assert.match(failed.error ?? '', /exit code 1/)
    assert.equal(failed.attempts, 1)

    const retried = await app.tasks.retry(created.id)
    assert.equal(retried.status, 'running')
    assert.equal(retried.attempts, 2)
    assert.equal(retried.history.length, 2)
    assert.equal(retried.history[0]?.status, 'failed')
    assert.equal(retried.history[1]?.status, 'running')

    const completed = await waitSettled(app.tasks, created.id)
    assert.equal(completed.status, 'completed')
    assert.equal(completed.attempts, 2)
    assert.deepEqual(completed.history.map((attempt) => attempt.status), ['failed', 'completed'])
    const types = await journalTypes(app.home)
    assert.deepEqual(types, ['task/created', 'task/started', 'task/finished', 'task/retried', 'task/finished'])
  } finally {
    await app.cleanup()
  }
})

test('3) 重启：同一 home 的新服务把 running 标成 interrupted，不自动重跑', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tasks-restart-'))
  try {
    // 手工写一条「上次进程留下的 running 快照」，模拟崩溃。
    await mkdir(join(home, 'tasks'), { recursive: true })
    const now = Date.now()
    const running: TaskRecord = {
      id: 'task-1-deadbe',
      kind: 'shell',
      title: 'crashed task',
      instruction: SUCCESS,
      status: 'running',
      attempts: 1,
      history: [{ attempt: 1, status: 'running', jobId: 'shell-old', startedAt: now }],
      createdAt: now,
      updatedAt: now,
      jobId: 'shell-old',
    }
    await writeFile(
      taskJournalPath(home),
      `${JSON.stringify({ type: 'task/started', at: now, task: running })}\n`,
      'utf8',
    )

    const app = await boot(home)
    try {
      const task = await app.tasks.get('task-1-deadbe')
      assert.equal(task?.status, 'interrupted')
      assert.match(task?.error ?? '', /process restarted/)
      assert.equal(task?.history[0]?.status, 'interrupted')
      assert.equal(task?.attempts, 1)
      // 没有自动执行：新进程的 jobs 里没有这个任务。
      assert.deepEqual(app.ctx.jobs.list(), [])
      const types = await journalTypes(home)
      assert.deepEqual(types, ['task/started', 'task/interrupted'])
    } finally {
      await app.ctx.fiber.dispose()
      await rm(app.cwd, { recursive: true, force: true })
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('4) dispose 时仍 running 的任务标成 interrupted，不自动重跑', async () => {
  const app = await boot()
  const home = app.home
  const created = await app.tasks.create({ title: 'long running', instruction: LONG })
  const started = await app.tasks.start(created.id)
  assert.equal(started.status, 'running')
  // 只释放应用装上来的任务工具与 harness；journal 保留，模拟进程退出。
  await app.ctx.fiber.dispose()
  await rm(app.cwd, { recursive: true, force: true })

  const second = await boot(home)
  try {
    const task = await second.tasks.get(created.id)
    assert.equal(task?.status, 'interrupted')
    assert.match(task?.error ?? '', /harness disposed|process restarted/)
    assert.equal(task?.attempts, 1)
    assert.equal(second.ctx.jobs.list().length, 0)
  } finally {
    await second.cleanup()
  }
})

test('5) cancel：pending 直接取消，running 通过 jobs 停止', async () => {
  const app = await boot()
  try {
    const pending = await app.tasks.create({ title: 'pending', instruction: SUCCESS })
    const cancelled = await app.tasks.cancel(pending.id)
    assert.equal(cancelled.status, 'cancelled')
    assert.match(cancelled.error ?? '', /cancelled before it started/)

    const long = await app.tasks.create({ title: 'long', instruction: LONG })
    const running = await app.tasks.start(long.id)
    const stopped = await app.tasks.cancel(long.id)
    assert.equal(stopped.status, 'cancelled')
    assert.match(stopped.error ?? '', /cancelled by the user/)
    assert.equal(stopped.history[0]?.status, 'cancelled')
    const settled = await waitFor(
      () => app.ctx.jobs.get(running.jobId ?? '')?.status,
      'job to settle',
    )
    assert.equal(settled, 'killed')
  } finally {
    await app.cleanup()
  }
})

test('6) 非法转换、owner 隔离、坏 kind/标题都明确报错', async () => {
  const app = await boot()
  try {
    const created = await app.tasks.create({ title: 'guarded', instruction: SUCCESS, owner: 's1' })
    // owner 隔离。
    assert.deepEqual(await app.tasks.list('s2'), [])
    assert.equal(await app.tasks.get(created.id, 's2'), undefined)
    await assert.rejects(() => app.tasks.start(created.id, 's2'), /unknown or not visible task/)
    assert.equal((await app.tasks.list('s1')).length, 1)
    assert.equal((await app.tasks.list(undefined)).length, 0)

    // 非法状态转换。
    await app.tasks.start(created.id, 's1')
    await assert.rejects(() => app.tasks.start(created.id, 's1'), /only pending tasks can start/)
    const done = await waitSettled(app.tasks, created.id, 's1')
    assert.equal(done.status, 'completed')
    await assert.rejects(() => app.tasks.retry(created.id, 's1'), /retry needs/)
    await assert.rejects(() => app.tasks.cancel(created.id, 's1'), /only pending or running/)

    const pending = await app.tasks.create({ title: 'pending', instruction: SUCCESS })
    await assert.rejects(() => app.tasks.retry(pending.id), /retry needs/)

    await assert.rejects(
      () => app.tasks.create({ title: 'bad', instruction: SUCCESS, kind: 'http' }),
      /only supports "shell"/,
    )
    await assert.rejects(() => app.tasks.create({ title: ' ', instruction: SUCCESS }), /title must be a non-empty/)
    await assert.rejects(() => app.tasks.create({ title: 'x', instruction: '  ' }), /instruction must be a non-empty/)
  } finally {
    await app.cleanup()
  }
})

test('7) 坏 journal 行：带文件与行号报错，不静默丢', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tasks-bad-'))
  try {
    await mkdir(join(home, 'tasks'), { recursive: true })
    await writeFile(
      taskJournalPath(home),
      `${JSON.stringify({ type: 'task/created', at: 1, task: {
        id: 'task-1-a', kind: 'shell', title: 'ok', instruction: 'true', status: 'pending',
        attempts: 0, history: [], createdAt: 1, updatedAt: 1,
      } })}\n{not json\n`,
      'utf8',
    )
    await assert.rejects(() => readTaskJournal(home), /tasks\.jsonl:2 is not valid JSON/)
    await assert.rejects(() => boot(home), /is not valid JSON/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('8) 工具层：task_create/list/start 端到端（审批通过）', async () => {
  const app = await boot(undefined, { approve: () => true })
  try {
    const create = await app.ctx.tools.execute([{
      callId: 'c1',
      name: 'task_create',
      arguments: JSON.stringify({ title: 'tool task', instruction: SUCCESS }),
    }])
    const created = JSON.parse(create.results[0]!.content) as TaskRecord
    assert.equal(created.status, 'pending')

    const list = await app.ctx.tools.execute([{ callId: 'c2', name: 'task_list', arguments: '{}' }])
    assert.match(list.results[0]!.content, new RegExp(created.id))

    const start = await app.ctx.tools.execute([{
      callId: 'c3',
      name: 'task_start',
      arguments: JSON.stringify({ id: created.id }),
    }])
    assert.equal(JSON.parse(start.results[0]!.content).status, 'running')
    await waitSettled(app.tasks, created.id)

    const after = await app.ctx.tools.execute([{ callId: 'c4', name: 'task_list', arguments: '{}' }])
    assert.match(after.results[0]!.content, /completed/)
  } finally {
    await app.cleanup()
  }
})

test('9) 工具路径审批：拒绝时任务仍 pending、无 job、无副作用；批准后执行', async () => {
  const requests: Array<{ command: string; cwd: string }> = []
  let allowed = false
  const app = await boot(undefined, {
    approve: (request) => {
      requests.push(request)
      return allowed
    },
  })
  const marker = join(app.cwd, 'approved.txt')
  try {
    const instruction = 'node -e "require(\'fs\').writeFileSync(\'approved.txt\',\'x\')"'
    const create = await app.ctx.tools.execute([{
      callId: 'c1',
      name: 'task_create',
      arguments: JSON.stringify({ title: 'needs approval', instruction }),
    }])
    const created = JSON.parse(create.results[0]!.content) as TaskRecord

    const rejected = await app.ctx.tools.execute([{
      callId: 'c2',
      name: 'task_start',
      arguments: JSON.stringify({ id: created.id }),
    }])
    assert.equal(rejected.results[0]?.isError, true)
    assert.match(rejected.results[0]!.content, /task_start rejected by policy/)
    assert.deepEqual(requests, [{ command: instruction, cwd: app.cwd }])
    assert.equal((await app.tasks.get(created.id))?.status, 'pending')
    assert.deepEqual(app.ctx.jobs.list(), [])
    await assert.rejects(() => stat(marker), /ENOENT/)

    allowed = true
    const started = await app.ctx.tools.execute([{
      callId: 'c3',
      name: 'task_start',
      arguments: JSON.stringify({ id: created.id }),
    }])
    assert.equal(started.results[0]?.isError, false)
    assert.equal(JSON.parse(started.results[0]!.content).status, 'running')
    await waitSettled(app.tasks, created.id)
    assert.equal(await readFile(marker, 'utf8'), 'x')
    assert.equal(requests.length, 2)
  } finally {
    await app.cleanup()
  }
})

test('10) 没有 approval provider：工具路径失败关闭，不执行命令', async () => {
  const app = await boot()
  const marker = join(app.cwd, 'no-provider.txt')
  try {
    const instruction = 'node -e "require(\'fs\').writeFileSync(\'no-provider.txt\',\'x\')"'
    const create = await app.ctx.tools.execute([{
      callId: 'c1',
      name: 'task_create',
      arguments: JSON.stringify({ title: 'fail closed', instruction }),
    }])
    const created = JSON.parse(create.results[0]!.content) as TaskRecord
    const start = await app.ctx.tools.execute([{
      callId: 'c2',
      name: 'task_start',
      arguments: JSON.stringify({ id: created.id }),
    }])
    assert.equal(start.results[0]?.isError, true)
    assert.match(start.results[0]!.content, /no approval provider mounted/)
    assert.equal((await app.tasks.get(created.id))?.status, 'pending')
    assert.deepEqual(app.ctx.jobs.list(), [])
    await assert.rejects(() => stat(marker), /ENOENT/)
  } finally {
    await app.cleanup()
  }
})
