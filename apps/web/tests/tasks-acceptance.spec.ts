/**
 * 任务持久化验收：真实 shell 任务（tools / 重启中断 / HTTP API / CLI）。
 *
 * 子进程不做 mock；断言落在任务记录、journal、record/job 事件、HTTP 状态与真实文件上。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness } from '@new-harness/base'
import type { HarnessOptions } from '@new-harness/base'
import type { ChatRequest, StreamEvent } from '@new-harness/llm'
import type { startWebHost } from '@new-harness/web'
import type {} from '@new-harness/tasks'
import type {} from '@new-harness/jobs'
import { makeDistFixture } from './dist-fixture.ts'
import { withJudgeStub } from './judge-stub.ts'

type Harness = Awaited<ReturnType<typeof createHarness>>
type ProviderFactory = NonNullable<HarnessOptions['llmFactory']>
type WebHost = Awaited<ReturnType<typeof startWebHost>>

interface ToolResultData {
  callId: string
  content: string
  isError?: boolean
}

interface JournalLine {
  type: string
  task: {
    id: string
    status: string
    attempts: number
    history: Array<{ attempt: number; status: string; jobId?: string }>
    jobId?: string
  }
}

interface ApiTask {
  id: string
  title: string
  instruction: string
  status: string
  attempts: number
  owner?: string
  jobId?: string
  history: Array<{ attempt: number; status: string; jobId?: string; startedAt?: number; endedAt?: number }>
}

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

/** 关掉与任务无关的重型行，保持验收快速且无网络。 */
const LIGHT_OPTIONS = {
  plugins: false,
  skills: false,
  mcp: false,
  lsp: false,
  subagents: false,
  team: false,
  schedule: false,
  feedback: false,
  goal: false,
  memory: false,
  sessionTools: false,
  instructions: false,
  environment: false,
} as const

/** 会写真实文件的短命令。 */
function quickInstruction(file: string): string {
  return `node -e "require('fs').writeFileSync('${file}','done')"`
}

/** 先写一行计数再挂住的长命令；重启/取消时必须被终止。 */
function longInstruction(file: string): string {
  return `node -e "require('fs').appendFileSync('${file}','x\\n'); setTimeout(()=>{}, 7000)"`
}

/** 临时目录清理：Windows 上刚结束的子进程可能短暂占用 cwd，按退避重试。 */
const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 60, retryDelay: 200 } as const

/** 轮询公开状态，直到探针返回非 undefined；不靠固定 sleep 猜时序。 */
async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  description: string,
  timeoutMs = 30_000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/** 读一份任务的 journal 全量快照。 */
async function readJournal(home: string): Promise<JournalLine[]> {
  const text = await readFile(join(home, 'tasks', 'tasks.jsonl'), 'utf8')
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as JournalLine)
}

/** 数一个计数文件里的非空行。 */
async function countLines(file: string): Promise<number> {
  try {
    const text = await readFile(file, 'utf8')
    return text.split('\n').filter((line) => line.length > 0).length
  } catch {
    return 0
  }
}

/** 从请求里取最后一条 tool 结果内容。 */
function lastToolContent(request: ChatRequest): string {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index]
    if (message.role === 'tool' && typeof message.content === 'string') return message.content
  }
  throw new Error('request contains no tool result message')
}

/** 脚本 provider：task_create → task_start → 收尾。 */
function taskStartProvider(state: { instruction: string; taskId?: string }): ProviderFactory {
  let calls = 0
  return () => ({
    async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
      calls += 1
      if (calls === 1) {
        yield {
          type: 'tool-call',
          callId: 'call-create',
          name: 'task_create',
          arguments: JSON.stringify({ title: 'acceptance task', instruction: state.instruction }),
        }
        yield { type: 'done', finishReason: 'tool-calls' }
        return
      }
      if (calls === 2) {
        const created = JSON.parse(lastToolContent(request)) as { id: string }
        state.taskId = created.id
        yield { type: 'tool-call', callId: 'call-start', name: 'task_start', arguments: JSON.stringify({ id: created.id }) }
        yield { type: 'done', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'done' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
}

/** 脚本 provider：task_retry → 收尾。 */
function taskRetryProvider(taskId: string): ProviderFactory {
  let calls = 0
  return () => ({
    async *stream(): AsyncGenerator<StreamEvent> {
      calls += 1
      if (calls === 1) {
        yield { type: 'tool-call', callId: 'call-retry', name: 'task_retry', arguments: JSON.stringify({ id: taskId }) }
        yield { type: 'done', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'retried' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
}

/** 取一个必须可见的任务。 */
async function requireTask(harness: Harness, taskId: string) {
  const task = await harness.ctx.tasks.get(taskId, harness.sessionId)
  assert.ok(task, `task ${taskId} should be visible to ${harness.sessionId}`)
  return task
}

/** 等任务进入终态。 */
async function waitTaskTerminal(harness: Harness, taskId: string) {
  return await waitFor(
    async () => {
      const task = await harness.ctx.tasks.get(taskId, harness.sessionId)
      if (!task) return undefined
      return task.status === 'pending' || task.status === 'running' ? undefined : task
    },
    `task ${taskId} terminal status`,
  )
}

/** 跑一次脚本 provider 的回合。 */
async function runTurn(harness: Harness, content: string): Promise<void> {
  harness.agent.send({ content })
  await harness.agent.whenIdle()
}

test('task_start 在 approve=false 时保持 pending：无 job、无副作用、journal 只有 created', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-tasks-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-tasks-cwd-'))
  try {
    const state: { instruction: string; taskId?: string } = { instruction: quickInstruction('blocked.txt') }
    const harness = await createHarness({
      cwd,
      home,
      ...LIGHT_OPTIONS,
      llmFactory: withJudgeStub(taskStartProvider(state)),
      approve: () => false,
    })
    try {
      await runTurn(harness, 'create and start it')
      assert.ok(state.taskId, 'task_create 必须返回任务 id')
      const task = await requireTask(harness, state.taskId)
      assert.equal(task.status, 'pending')
      assert.equal(task.attempts, 0)
      assert.deepEqual(task.history, [])

      const jobs = await harness.ctx.jobs.list(harness.sessionId)
      assert.deepEqual(jobs, [], '被拒绝的 task_start 不能创建 job')
      assert.equal(harness.record.events().filter((event) => event.type === 'job/start').length, 0)

      const startResults = harness.record
        .events()
        .filter((event) => event.type === 'tool/result')
        .map((event) => event.data as ToolResultData)
        .filter((result) => result.callId === 'call-start')
      assert.equal(startResults.length, 1)
      assert.equal(startResults[0].isError, true, '审批拒绝必须以 isError 结果返回')
      assert.equal(existsSync(join(cwd, 'blocked.txt')), false, '未审批的任务不能执行命令')

      const journal = await readJournal(home)
      assert.deepEqual(journal.map((line) => line.type), ['task/created'])
      assert.equal(journal[0].task.status, 'pending')
    } finally {
      await harness.dispose()
    }
  } finally {
    await rm(home, REMOVE_OPTIONS)
    await rm(cwd, REMOVE_OPTIONS)
  }
})

test('task_start 在 approve=true 时 running→completed 并写出真实文件', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-tasks-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-tasks-cwd-'))
  try {
    const state: { instruction: string; taskId?: string } = { instruction: quickInstruction('task-out.txt') }
    const harness = await createHarness({
      cwd,
      home,
      ...LIGHT_OPTIONS,
      llmFactory: withJudgeStub(taskStartProvider(state)),
      approve: () => true,
    })
    try {
      await runTurn(harness, 'create and start it')
      assert.ok(state.taskId, 'task_create 必须返回任务 id')

      const started = await requireTask(harness, state.taskId)
      assert.equal(started.attempts, 1)
      assert.equal(started.history.length, 1)
      assert.ok(
        started.status === 'running' || started.status === 'completed',
        `刚启动的任务必须处于 running 或已经 completed，实际 ${started.status}`,
      )
      assert.ok(
        started.history[0].status === 'running' || started.history[0].status === 'completed',
        '第 1 次尝试必须记录为 running（或已结算为 completed）',
      )
      assert.ok(started.history[0].jobId, 'attempt 必须记录 job id')
      assert.equal(started.jobId, started.history[0].jobId)

      const jobStarts = harness.record.events().filter((event) => event.type === 'job/start')
      assert.equal(jobStarts.length, 1, 'task_start 必须登记恰好一个后台 job')

      const startResults = harness.record
        .events()
        .filter((event) => event.type === 'tool/result')
        .map((event) => event.data as ToolResultData)
        .filter((result) => result.callId === 'call-start')
      assert.equal(startResults.length, 1)
      const returned = JSON.parse(startResults[0].content) as { status: string; jobId?: string }
      assert.equal(returned.status, 'running', 'task_start 返回的是 running 快照')
      assert.equal(returned.jobId, started.jobId)

      const finished = await waitTaskTerminal(harness, state.taskId)
      assert.equal(finished.status, 'completed')
      assert.equal(finished.attempts, 1)
      assert.equal(finished.history.length, 1)
      assert.equal(finished.history[0].status, 'completed')
      assert.equal(finished.history[0].jobId, started.jobId)
      assert.equal(typeof finished.history[0].endedAt, 'number')
      assert.equal(await readFile(join(cwd, 'task-out.txt'), 'utf8'), 'done', '命令必须真正执行')

      const journal = await readJournal(home)
      assert.deepEqual(
        journal.map((line) => line.type),
        ['task/created', 'task/started', 'task/finished'],
      )
      assert.equal(journal.at(-1)?.task.status, 'completed')
      assert.equal(journal.at(-1)?.task.attempts, 1)
    } finally {
      await harness.dispose()
    }
  } finally {
    await rm(home, REMOVE_OPTIONS)
    await rm(cwd, REMOVE_OPTIONS)
  }
})

test('重启把 running 标成 interrupted 且不自动重跑；task_retry 后 attempts+1、旧 history 保留、命令执行第二次', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-tasks-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-tasks-cwd-'))
  const countFile = join(cwd, 'count.txt')
  try {
    const state: { instruction: string; taskId?: string } = { instruction: longInstruction('count.txt') }
    const first = await createHarness({
      cwd,
      home,
      ...LIGHT_OPTIONS,
      llmFactory: withJudgeStub(taskStartProvider(state)),
      approve: () => true,
    })
    const sessionId = first.sessionId
    let taskId = ''
    let firstJobId = ''
    try {
      await runTurn(first, 'start the long task')
      assert.ok(state.taskId)
      taskId = state.taskId
      const running = await requireTask(first, taskId)
      assert.equal(running.status, 'running')
      firstJobId = running.jobId ?? ''
      assert.ok(firstJobId)
      await waitFor(async () => ((await countLines(countFile)) >= 1 ? true : undefined), 'first command write', 15_000)
    } finally {
      await first.dispose()
    }

    assert.equal(await countLines(countFile), 1, 'dispose 前命令只执行一次')

    const second = await createHarness({
      cwd,
      home,
      sessionId,
      ...LIGHT_OPTIONS,
      llmFactory: withJudgeStub(taskRetryProvider(taskId)),
      approve: () => true,
    })
    try {
      const interrupted = await requireTask(second, taskId)
      assert.equal(interrupted.status, 'interrupted')
      assert.match(interrupted.error ?? '', /not retried/)
      assert.equal(interrupted.attempts, 1)
      assert.equal(interrupted.history.length, 1)
      assert.equal(interrupted.history[0].status, 'interrupted')
      assert.equal(interrupted.history[0].jobId, firstJobId)
      assert.equal(typeof interrupted.history[0].endedAt, 'number')
      assert.match(interrupted.history[0].error ?? '', /not retried/)

      assert.deepEqual(await second.ctx.jobs.list(sessionId), [], '重启后不能重建 job')
      assert.equal(
        (await readJournal(home)).filter((line) => line.type === 'task/retried').length,
        0,
        '重启不能自动重试任务',
      )
      await new Promise((resolve) => setTimeout(resolve, 400))
      assert.equal(await countLines(countFile), 1, '重启后命令计数不能增加（不自动重跑）')

      await runTurn(second, 'retry the task')
      const retried = await requireTask(second, taskId)
      assert.equal(retried.attempts, 2)
      assert.equal(retried.status, 'running')
      assert.equal(retried.history.length, 2)
      assert.equal(retried.history[0].status, 'interrupted', '旧 attempt 必须保留')
      assert.equal(retried.history[0].jobId, firstJobId)
      assert.equal(retried.history[1].status, 'running')
      assert.notEqual(retried.history[1].jobId, firstJobId)

      await waitFor(async () => ((await countLines(countFile)) >= 2 ? true : undefined), 'retried command second write', 15_000)
      assert.equal(await countLines(countFile), 2, 'retry 必须真正执行第二次命令')

      const journal = await readJournal(home)
      assert.ok(journal.some((line) => line.type === 'task/interrupted'))
      const retriedLine = journal.find((line) => line.type === 'task/retried')
      assert.ok(retriedLine, 'journal 必须记录 task/retried')
      assert.equal(retriedLine.task.attempts, 2)
      assert.equal(retriedLine.task.history.length, 2)

      const current = await requireTask(second, taskId)
      if (current.status === 'running') {
        const cancelled = await second.ctx.tasks.cancel(taskId, sessionId)
        assert.equal(cancelled.status, 'cancelled')
      }
    } finally {
      await second.dispose()
    }
  } finally {
    await rm(home, REMOVE_OPTIONS)
    await rm(cwd, REMOVE_OPTIONS)
  }
})

test('HTTP API：tasks 列表/创建/start/retry/cancel、409 非法转换、404 未知与不可见、start 不询问 approval', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-tasks-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-tasks-cwd-'))
  const dist = await makeDistFixture()
  const previousDist = process.env.HARNESS_DIST
  try {
    // 另一个 session 的任务对 Web 会话不可见。
    const seed = await createHarness({ cwd, home, ...LIGHT_OPTIONS })
    let invisibleId = ''
    try {
      const invisible = await seed.ctx.tasks.create({
        title: 'invisible task',
        instruction: quickInstruction('invisible.txt'),
        owner: seed.sessionId,
      })
      invisibleId = invisible.id
    } finally {
      await seed.dispose()
    }

    process.env.HARNESS_DIST = dist
    const { startWebHost } = await import('@new-harness/web')
    const host: WebHost = await startWebHost({
      home,
      cwd,
      port: 0,
      approve: () => false,
      ...LIGHT_OPTIONS,
    })
    try {
      const request = async (path: string, init?: RequestInit) => {
        const response = await fetch(host.url + path, init)
        const text = await response.text()
        return { status: response.status, body: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : undefined }
      }
      const postTask = (body: unknown) =>
        request('/api/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })

      const initial = await request('/api/tasks')
      assert.equal(initial.status, 200)
      assert.equal(initial.body?.schemaVersion, 1)
      assert.equal(initial.body?.available, true)
      assert.deepEqual(initial.body?.tasks, [], '不可见 session 的任务不能出现在列表里')

      for (const action of ['start', 'retry', 'cancel']) {
        const invisible = await request(`/api/tasks/${invisibleId}/${action}`, { method: 'POST' })
        assert.equal(invisible.status, 404, `不可见任务的 ${action} 必须 404`)
        const unknown = await request(`/api/tasks/task-does-not-exist/${action}`, { method: 'POST' })
        assert.equal(unknown.status, 404, `未知任务的 ${action} 必须 404`)
      }

      const createdResponse = await postTask({ title: 'api task', instruction: quickInstruction('api-out.txt') })
      assert.equal(createdResponse.status, 200)
      const created = createdResponse.body?.task as ApiTask
      assert.equal(created.status, 'pending')
      assert.equal(created.attempts, 0)
      assert.equal(created.owner, host.sessionId)

      // approve 恒为 false，但 HTTP start 是用户操作：必须直接开始并完成。
      const startResponse = await request(`/api/tasks/${created.id}/start`, { method: 'POST' })
      assert.equal(startResponse.status, 200)
      const started = startResponse.body?.task as ApiTask
      assert.equal(started.status, 'running')
      assert.equal(started.attempts, 1)
      assert.equal(started.history.length, 1)
      assert.ok(started.history[0].jobId)

      const finished = await waitFor(
        async () => {
          const list = await request('/api/tasks')
          const tasks = list.body?.tasks as ApiTask[]
          const task = tasks.find((entry) => entry.id === created.id)
          return task && task.status !== 'running' && task.status !== 'pending' ? task : undefined
        },
        'api task completion',
      )
      assert.equal(finished.status, 'completed')
      assert.equal(finished.attempts, 1)
      assert.equal(await readFile(join(cwd, 'api-out.txt'), 'utf8'), 'done', 'HTTP start 必须真正执行命令')

      assert.equal((await request(`/api/tasks/${created.id}/start`, { method: 'POST' })).status, 409)
      assert.equal((await request(`/api/tasks/${created.id}/retry`, { method: 'POST' })).status, 409)
      assert.equal((await request(`/api/tasks/${created.id}/cancel`, { method: 'POST' })).status, 409)

      const secondResponse = await postTask({ title: 'retry me', instruction: quickInstruction('api-retry-out.txt') })
      const second = secondResponse.body?.task as ApiTask
      assert.equal(second.status, 'pending')
      assert.equal((await request(`/api/tasks/${second.id}/retry`, { method: 'POST' })).status, 409, 'pending 不能 retry')

      const cancelled = await request(`/api/tasks/${second.id}/cancel`, { method: 'POST' })
      assert.equal(cancelled.status, 200)
      assert.equal((cancelled.body?.task as ApiTask).status, 'cancelled')
      assert.equal((await request(`/api/tasks/${second.id}/cancel`, { method: 'POST' })).status, 409, 'cancelled 不能再次 cancel')

      const retryResponse = await request(`/api/tasks/${second.id}/retry`, { method: 'POST' })
      assert.equal(retryResponse.status, 200)
      const retried = retryResponse.body?.task as ApiTask
      assert.equal(retried.status, 'running')
      assert.equal(retried.attempts, 1, 'retry 必须 attempts+1')

      const retriedFinal = await waitFor(
        async () => {
          const list = await request('/api/tasks')
          const tasks = list.body?.tasks as ApiTask[]
          const task = tasks.find((entry) => entry.id === second.id)
          return task && task.status !== 'running' && task.status !== 'pending' ? task : undefined
        },
        'api retried task completion',
      )
      assert.equal(retriedFinal.status, 'completed')
      assert.equal(retriedFinal.attempts, 1)
      assert.equal(await readFile(join(cwd, 'api-retry-out.txt'), 'utf8'), 'done')

      const finalList = await request('/api/tasks')
      const visibleTasks = finalList.body?.tasks as ApiTask[]
      assert.deepEqual(
        visibleTasks.map((task) => task.id).sort(),
        [created.id, second.id].sort(),
        '列表只能包含当前 session 可见的任务',
      )

      const journal = await readJournal(home)
      const types = journal.map((line) => line.type)
      for (const expected of ['task/created', 'task/started', 'task/finished', 'task/cancelled', 'task/retried']) {
        assert.ok(types.includes(expected), `journal 必须包含 ${expected}`)
      }
    } finally {
      await host.close()
    }
  } finally {
    if (previousDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previousDist
    await rm(home, REMOVE_OPTIONS)
    await rm(cwd, REMOVE_OPTIONS)
    await rm(dist, REMOVE_OPTIONS)
  }
})

test('CLI tasks 只读：JSON 列表与单任务历史能读到真实任务，且不修改 journal', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-tasks-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-tasks-cwd-'))
  try {
    const harness = await createHarness({ cwd, home, ...LIGHT_OPTIONS })
    let taskId = ''
    let jobId = ''
    try {
      const task = await harness.ctx.tasks.create({
        title: 'cli task',
        instruction: quickInstruction('cli-out.txt'),
        owner: harness.sessionId,
      })
      taskId = task.id
      await harness.ctx.tasks.start(taskId, harness.sessionId)
      const finished = await waitTaskTerminal(harness, taskId)
      assert.equal(finished.status, 'completed')
      jobId = finished.jobId ?? ''
      assert.ok(jobId)
    } finally {
      await harness.dispose()
    }

    const journalBefore = await readFile(join(home, 'tasks', 'tasks.jsonl'), 'utf8')

    const jsonList = await runCli(['tasks', '--home', home, '--json'])
    assert.equal(jsonList.code, 0, jsonList.stderr)
    const listed = JSON.parse(jsonList.stdout) as ApiTask[]
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, taskId)
    assert.equal(listed[0].title, 'cli task')
    assert.equal(listed[0].status, 'completed')
    assert.equal(listed[0].attempts, 1)
    assert.equal(listed[0].history[0].jobId, jobId)

    const textList = await runCli(['tasks', '--home', home])
    assert.equal(textList.code, 0, textList.stderr)
    assert.match(textList.stdout, new RegExp(`^tasks  .*tasks\\.jsonl  count=1$`, 'm'))
    assert.match(textList.stdout, new RegExp(`^${taskId}  completed  kind=shell  attempts=1  `, 'm'))
    assert.match(textList.stdout, /cli task/)

    const one = await runCli(['tasks', taskId, '--home', home])
    assert.equal(one.code, 0, one.stderr)
    assert.match(one.stdout, new RegExp(`^task ${taskId}$`, 'm'))
    assert.match(one.stdout, /status\s+completed/)
    assert.match(one.stdout, /attempts\s+1/)
    assert.match(one.stdout, /instruction\s+node -e /)
    assert.match(one.stdout, /attempts:/)
    assert.match(one.stdout, new RegExp(`#1  completed  job=${jobId}`))

    const oneJson = await runCli(['tasks', taskId, '--home', home, '--json'])
    assert.equal(oneJson.code, 0, oneJson.stderr)
    const single = JSON.parse(oneJson.stdout) as ApiTask
    assert.equal(single.id, taskId)
    assert.equal(single.status, 'completed')
    assert.equal(single.history[0].jobId, jobId)

    assert.equal(await readFile(join(home, 'tasks', 'tasks.jsonl'), 'utf8'), journalBefore, 'tasks 命令必须是只读的')
  } finally {
    await rm(home, REMOVE_OPTIONS)
    await rm(cwd, REMOVE_OPTIONS)
  }
})

/** 用仓库自带的 tsx 跑 CLI 子进程。 */
function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', join(REPO_ROOT, 'apps/cli/src/bin.ts'), ...args], {
      cwd: REPO_ROOT,
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`CLI timed out: ${args.join(' ')}`))
    }, 120_000)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}
