/**
 * 可跨重启的任务库：把 tâche 的生命周期记进 `<home>/tasks/tasks.jsonl`，执行交给
 * 现有 `ctx.jobs`（本包不改 jobs 内部），job 结算回写状态；重启时把仍为 running 的
 * 任务标成 interrupted 并写明原因，绝不自动重跑；`task_retry` 才会显式开始下一次
 * attempt 并保留旧记录。
 *
 * 设计取舍：
 * - 一个 home 一个进程内共享的 Store：Web 宿主同时打开多个会话 harness 时不会把
 *   别人正在跑的任务误判为中断；新进程拿到同一个 home 时才做「重启中断」。
 * - journal 是 append-only 的完整快照行（`type` + `task`），最后一条生效；坏行带
 *   文件与行号报错，不跳过。
 * - 执行只支持 `kind: 'shell'`（v1）：job 的生产方调 `ctx.shell.run()`，所以沙箱
 *   仍由 shell provider 把关；start 是显式授权，不像 `job_start` 那样逐条问审批。
 *
 * @module @new-harness/tasks
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { Agent } from '@new-harness/agent'
import type { JobHandle, JobRunResult, JobSpec, JobView } from '@new-harness/jobs'
import type { ShellResult, ShellService } from '@new-harness/shell'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 任务状态；`cancelled` 是 cancel 的终态，其余五个是任务描述里的集合。 */
export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled'

/** 一次 attempt 的状态（不含 pending）。 */
export type TaskAttemptStatus = Exclude<TaskStatus, 'pending' | 'running'> | 'running'

/** journal 行的事件类型。 */
export type TaskEventType =
  | 'task/created'
  | 'task/started'
  | 'task/retried'
  | 'task/finished'
  | 'task/interrupted'
  | 'task/cancelled'

/** 任务的一次执行记录；旧 attempt 永远保留。 */
export interface TaskAttempt {
  /** 1-based attempt 序号。 */
  readonly attempt: number
  /** 这次 attempt 的状态。 */
  readonly status: TaskAttemptStatus
  /** 交给 jobs 的 job id；attempt 真正启动后才有。 */
  readonly jobId?: string
  /** 启动时间（epoch 毫秒）。 */
  readonly startedAt?: number
  /** 结束时间；未结束时省略。 */
  readonly endedAt?: number
  /** 失败/中断原因。 */
  readonly error?: string
  /** 结果摘要（输出尾部，最多 500 字符）。 */
  readonly result?: string
}

/** 一条持久任务。 */
export interface TaskRecord {
  /** 任务 id，形如 `task-<epochMs>-<6 hex>`。 */
  readonly id: string
  /** 任务类型；v1 只支持 `shell`。 */
  readonly kind: string
  /** 一行可读标题，也是 job 的 label。 */
  readonly title: string
  /** 执行指令；`shell` 任务就是命令原文。 */
  readonly instruction: string
  /** 当前状态。 */
  readonly status: TaskStatus
  /** 已开始的 attempt 数。 */
  readonly attempts: number
  /** 每次 attempt 的记录，按开始顺序。 */
  readonly history: readonly TaskAttempt[]
  /** 创建它的会话 id；省略表示无主任务（所有会话可见）。 */
  readonly owner?: string
  /** 创建时间（epoch 毫秒）。 */
  readonly createdAt: number
  /** 最近一次状态变化时间（epoch 毫秒）。 */
  readonly updatedAt: number
  /** 当前或最近一次 job id。 */
  readonly jobId?: string
  /** 失败/中断原因。 */
  readonly error?: string
  /** 结果摘要（输出尾部）。 */
  readonly result?: string
}

/** journal 的一行。 */
export interface TaskJournalEntry {
  /** 事件类型。 */
  readonly type: TaskEventType
  /** 事件时间（epoch 毫秒）。 */
  readonly at: number
  /** 这一行之后任务的完整快照。 */
  readonly task: TaskRecord
}

/** `mountTaskTools()` 与服务的选项。 */
export interface TaskStoreOptions {
  /** harness home；journal 写在 `<home>/tasks/tasks.jsonl`。 */
  readonly home: string
  /** shell 任务的工作目录。 */
  readonly cwd: string
}

/** 审批 seam 的最小形状；`ctx.approval` 结构上兼容。 */
export interface TaskApprovalLike {
  /**
   * 询问一次命令审批。
   * @param request - 命令、目录与发起工具。
   * @returns 是否允许。
   */
  decide(request: {
    readonly kind: 'command'
    readonly command: string
    readonly cwd: string
    readonly tool: string
  }): boolean | Promise<boolean>
}

/**
 * 工具路径的审批函数；与 `job_start` 的 `approve` 同形。
 * @param request - 命令与工作目录。
 * @returns 是否允许。
 */
export type TaskApprover = (request: {
  readonly command: string
  readonly cwd: string
}) => boolean | Promise<boolean>

/** `mountTaskTools()` 的选项；审批只作用于模型工具路径。 */
export interface TaskMountOptions extends TaskStoreOptions {
  /** 显式审批函数；优先于 `ctx.approval`。 */
  readonly approve?: TaskApprover
  /** 显式审批服务；省略时用 `ctx.approval`。 */
  readonly approval?: TaskApprovalLike
}

/** 从 journal 读出的全部任务（不启动服务、不执行任何东西）。 */
export interface TaskJournalSnapshot {
  /** 任务，按 id 首次出现的顺序。 */
  readonly tasks: readonly TaskRecord[]
  /** journal 文件路径。 */
  readonly file: string
}

/** 内部用的 job 视图最小形状。 */
interface JobViewLike {
  readonly id: string
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  readonly exitCode?: number | null
  readonly detail?: string
  readonly owner?: string
}

/** 内部用的 jobs 服务最小形状。 */
interface JobsLike {
  start(spec: JobSpec): Promise<JobView>
  kill(id: string, owner?: string, reason?: string): Promise<JobView>
  readAt?(id: string, owner?: string, offset?: number): { output: string }
}

/** job 的生产方句柄最小形状。 */
type JobHandleLike = JobHandle

/** 启动一次 attempt 需要的环境。 */
interface StartDeps {
  /** jobs 服务；没有时明确报错。 */
  readonly jobs: JobsLike | undefined
  /** shell 服务；没有时该 attempt 以失败结算。 */
  readonly shell: ShellService | undefined
  /** 工作目录。 */
  readonly cwd: string
  /** 调用方 agent；用于 per-agent sandbox。 */
  readonly agent?: Agent
  /** 工具路径的审批；省略时（API/程序调用）不询问。 */
  readonly approve?: (instruction: string) => Promise<void>
}

/** 任务 id 的合法形状：只允许字母数字、点、下划线与短横线。 */
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** 结果摘要上限（字符）。 */
const RESULT_SUMMARY_CHARS = 500

/** 一个 home 一个进程内共享的 Store。 */
const stores = new Map<string, TaskStore>()

/**
 * 把错误压成单行文本。
 * @param error - 捕获到的值。
 * @returns 文本。
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 判断值是否为非数组的普通对象。
 * @param value - 待判断的值。
 * @returns 是对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * journal 文件路径。
 * @param home - harness home。
 * @returns `<home>/tasks/tasks.jsonl`。
 */
export function taskJournalPath(home: string): string {
  return join(home, 'tasks', 'tasks.jsonl')
}

/**
 * 校验一条任务的形状。
 * @param value - 原始 JSON 值。
 * @param file - journal 路径。
 * @param line - 行号（1-based）。
 * @returns 冻结的任务记录。
 */
function readTaskRecord(value: unknown, file: string, line: number): TaskRecord {
  if (!isRecord(value)) throw new Error(`${file}:${line} task must be a JSON object`)
  const status = value.status
  if (
    status !== 'pending'
    && status !== 'running'
    && status !== 'completed'
    && status !== 'failed'
    && status !== 'interrupted'
    && status !== 'cancelled'
  ) {
    throw new Error(`${file}:${line} has unknown task status ${JSON.stringify(status)}`)
  }
  if (typeof value.id !== 'string' || !TASK_ID_PATTERN.test(value.id)) {
    throw new Error(`${file}:${line} has an invalid task id`)
  }
  if (typeof value.kind !== 'string' || typeof value.title !== 'string' || typeof value.instruction !== 'string') {
    throw new Error(`${file}:${line} is missing kind/title/instruction`)
  }
  if (
    typeof value.createdAt !== 'number'
    || typeof value.updatedAt !== 'number'
    || typeof value.attempts !== 'number'
    || !Array.isArray(value.history)
  ) {
    throw new Error(`${file}:${line} is missing createdAt/updatedAt/attempts/history`)
  }
  const history = value.history.map((entry, index) => {
    if (!isRecord(entry) || typeof entry.attempt !== 'number' || typeof entry.status !== 'string') {
      throw new Error(`${file}:${line} history[${index}] must have attempt/status`)
    }
    return Object.freeze({
      attempt: entry.attempt,
      status: entry.status as TaskAttemptStatus,
      ...(typeof entry.jobId === 'string' ? { jobId: entry.jobId } : {}),
      ...(typeof entry.startedAt === 'number' ? { startedAt: entry.startedAt } : {}),
      ...(typeof entry.endedAt === 'number' ? { endedAt: entry.endedAt } : {}),
      ...(typeof entry.error === 'string' ? { error: entry.error } : {}),
      ...(typeof entry.result === 'string' ? { result: entry.result } : {}),
    })
  })
  return Object.freeze({
    id: value.id,
    kind: value.kind,
    title: value.title,
    instruction: value.instruction,
    status,
    attempts: value.attempts,
    history: Object.freeze(history),
    ...(typeof value.owner === 'string' ? { owner: value.owner } : {}),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(typeof value.jobId === 'string' ? { jobId: value.jobId } : {}),
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
    ...(typeof value.result === 'string' ? { result: value.result } : {}),
  })
}

/**
 * 只读 journal，不创建服务、不执行任何东西；CLI 的 `tasks` 命令与测试用它。
 *
 * 坏行直接报错（带文件与行号），最后一条同 id 的快照生效。
 * @param home - harness home。
 * @returns 任务快照。
 */
export async function readTaskJournal(home: string): Promise<TaskJournalSnapshot> {
  const file = taskJournalPath(home)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze({ tasks: Object.freeze([]), file })
    throw new Error(`cannot read task journal "${file}": ${messageOf(error)}`)
  }
  const latest = new Map<string, TaskRecord>()
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? ''
    if (line === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      throw new Error(`${file}:${index + 1} is not valid JSON: ${messageOf(error)}`)
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string' || !isRecord(parsed.task)) {
      throw new Error(`${file}:${index + 1} is not a task journal entry`)
    }
    const task = readTaskRecord(parsed.task, file, index + 1)
    latest.set(task.id, task)
  }
  return Object.freeze({ tasks: Object.freeze([...latest.values()]), file })
}

/**
 * 把任务渲染成一行摘要。
 * @param task - 任务。
 * @returns 文本。
 */
function formatTask(task: TaskRecord): string {
  return `${task.id}  ${task.status}  kind=${task.kind}  attempts=${task.attempts}`
    + `  updated=${new Date(task.updatedAt).toISOString()}  ${task.title}`
}

/**
 * 取结果摘要：输出尾部，最多 500 字符。
 * @param output - 命令输出。
 * @returns 摘要；空输出时为 undefined。
 */
function summarizeOutput(output: string): string | undefined {
  const text = output.trim()
  if (text === '') return undefined
  return text.length > RESULT_SUMMARY_CHARS ? text.slice(-RESULT_SUMMARY_CHARS) : text
}

/** 一个进程内的任务 Store：journal 写入、状态推进与 job 归属。 */
class TaskStore {
  readonly home: string
  readonly file: string
  readonly tasks = new Map<string, TaskRecord>()
  readonly key: string
  readonly #ready: Promise<void>
  #references = 0
  /** journal 写入链：同一文件的 append 不交错。 */
  #chain: Promise<void> = Promise.resolve()
  /** finish 的串行化：同一任务同时只写一次终态。 */
  readonly #finishes = new Map<string, Promise<TaskRecord>>()
  /** 正在运行的 task → 启动它的 jobs 与归属 service。 */
  readonly #runners = new Map<string, { readonly jobs: JobsLike; readonly service: TaskService }>()
  /** job id → task id。 */
  readonly #jobTasks = new Map<string, string>()
  /** 启动竞态：job 在映射建立前就结算了。 */
  readonly #earlySettled = new Map<string, JobViewLike>()
  /** 被显式取消的 task；job 结算成 killed 时用它区分 cancelled 与 interrupted。 */
  readonly #cancelled = new Set<string>()

  /**
   * @param home - harness home。
   */
  constructor(home: string) {
    this.key = resolve(home)
    this.home = this.key
    this.file = taskJournalPath(this.key)
    this.#ready = this.load()
    // 读取失败要在 mount 的 await 处抛出；这里先挂一个 catch，避免同一 rejection
    // 在 await 之前触发未处理拒绝告警。
    this.#ready.catch(() => {})
  }

  /** 等待首次加载完成；坏 journal 在这里抛出。 */
  async ready(): Promise<void> {
    await this.#ready
  }

  /** 增加一个引用（每个 TaskService 一个）。 */
  acquire(): void {
    this.#references += 1
  }

  /**
   * 释放一个引用；归零时从进程内注册表移除。
   * @param home - store 的 home。
   */
  release(): void {
    this.#references -= 1
    if (this.#references > 0) return
    if (stores.get(this.key) === this) stores.delete(this.key)
  }

  /** 读 journal，并把上一次进程留下的 running 任务标成 interrupted。 */
  async load(): Promise<void> {
    const snapshot = await readTaskJournal(this.home)
    for (const task of snapshot.tasks) this.tasks.set(task.id, task)
    for (const task of [...this.tasks.values()]) {
      if (task.status !== 'running') continue
      const now = Date.now()
      const error = 'process restarted before the job finished; not retried'
      const history = task.history.map((attempt) => attempt.status === 'running'
        ? Object.freeze({ ...attempt, status: 'interrupted' as const, endedAt: now, error })
        : attempt)
      const next: TaskRecord = Object.freeze({
        ...task,
        status: 'interrupted',
        history: Object.freeze(history),
        updatedAt: now,
        error,
      })
      this.tasks.set(next.id, next)
      await this.append('task/interrupted', next)
    }
  }

  /**
   * 追加一行 journal。
   * @param type - 事件类型。
   * @param task - 当前完整快照。
   */
  async append(type: TaskEventType, task: TaskRecord): Promise<void> {
    const entry: TaskJournalEntry = Object.freeze({ type, at: task.updatedAt, task })
    const line = `${JSON.stringify(entry)}\n`
    const next = this.#chain.then(async () => {
      await mkdir(join(this.home, 'tasks'), { recursive: true })
      await appendFile(this.file, line, 'utf8')
    })
    this.#chain = next.catch(() => {})
    await next
  }

  /**
   * 提交一个状态并落 journal。
   * @param type - 事件类型。
   * @param task - 新快照。
   * @returns 提交后的任务。
   */
  async commit(type: TaskEventType, task: TaskRecord): Promise<TaskRecord> {
    await this.append(type, task)
    this.tasks.set(task.id, task)
    return task
  }

  /**
   * 判断任务对调用方是否可见：无主任务对所有人可见，有主任务只对 owner。
   * @param task - 任务。
   * @param owner - 调用方会话 id。
   * @returns 可见时为 true。
   */
  visible(task: TaskRecord, owner: string | undefined): boolean {
    return task.owner === undefined || task.owner === owner
  }

  /**
   * 取一个可见任务。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @returns 任务；不存在或不可见时为 undefined。
   */
  get(id: string, owner: string | undefined): TaskRecord | undefined {
    const task = this.tasks.get(id)
    return task !== undefined && this.visible(task, owner) ? task : undefined
  }

  /**
   * 列出调用方可见的任务，按更新时间从新到旧。
   * @param owner - 调用方会话 id。
   * @returns 任务列表。
   */
  list(owner: string | undefined): readonly TaskRecord[] {
    return Object.freeze([...this.tasks.values()]
      .filter((task) => this.visible(task, owner))
      .sort((left, right) => right.updatedAt - left.updatedAt || (left.id < right.id ? 1 : -1)))
  }

  /**
   * 建一条 pending 任务。
   * @param input - 标题、指令、类型与 owner。
   * @returns 新任务。
   */
  async create(input: {
    readonly title: string
    readonly instruction: string
    readonly kind?: string
    readonly owner?: string
  }): Promise<TaskRecord> {
    const kind = input.kind ?? 'shell'
    if (kind !== 'shell') throw new Error(`unsupported task kind "${kind}"; v1 only supports "shell"`)
    if (typeof input.title !== 'string' || input.title.trim() === '') throw new Error('task title must be a non-empty string')
    if (typeof input.instruction !== 'string' || input.instruction.trim() === '') {
      throw new Error('task instruction must be a non-empty string')
    }
    const now = Date.now()
    const task: TaskRecord = Object.freeze({
      id: `task-${now}-${randomBytes(3).toString('hex')}`,
      kind,
      title: input.title.trim(),
      instruction: input.instruction,
      status: 'pending',
      attempts: 0,
      history: Object.freeze([]),
      ...(input.owner === undefined ? {} : { owner: input.owner }),
      createdAt: now,
      updatedAt: now,
    })
    return await this.commit('task/created', task)
  }

  /**
   * 启动一次 attempt：pending → running，或 retry 从失败/中断/取消再开始。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @param deps - jobs/shell/agent。
   * @param operation - `start` 或 `retry`。
   * @returns 启动后的任务快照。
   */
  async start(
    id: string,
    owner: string | undefined,
    deps: StartDeps & { readonly ownerService: TaskService },
    operation: 'start' | 'retry',
  ): Promise<TaskRecord> {
    const task = this.get(id, owner)
    if (task === undefined) throw new Error(`unknown or not visible task "${id}"`)
    if (task.owner !== undefined && task.owner !== owner) throw new Error(`task "${id}" belongs to another session`)
    if (operation === 'start' && task.status !== 'pending') {
      throw new Error(`task "${id}" is ${task.status}; only pending tasks can start`)
    }
    if (operation === 'retry' && task.status !== 'failed' && task.status !== 'interrupted' && task.status !== 'cancelled') {
      throw new Error(`task "${id}" is ${task.status}; retry needs a failed, interrupted or cancelled task`)
    }
    const jobs = deps.jobs
    if (jobs === undefined) throw new Error('task execution requires the jobs service (mount @new-harness/jobs first)')
    // 工具路径先审批：拒绝时任务保持 pending，不创建 job、不执行命令。
    // API 的 HTTP start 是用户显式操作，不传 approve，所以不走这里。
    if (deps.approve !== undefined) await deps.approve(task.instruction)
    const attempt = task.attempts + 1
    const startedAt = Date.now()
    let job: JobView
    try {
      job = await jobs.start({
        kind: 'shell',
        label: task.title.slice(0, 120),
        ...(task.owner === undefined ? {} : { owner: task.owner }),
        tool: operation === 'start' ? 'task_start' : 'task_retry',
        run: async (handle: JobHandleLike): Promise<JobRunResult> => {
          const shell = deps.shell
          if (shell === undefined) return { status: 'failed', detail: 'no shell provider mounted; command not run' }
          const controller = new AbortController()
          handle.onCancel(() => {
            controller.abort()
          })
          const result: ShellResult = await shell.run({
            command: task.instruction,
            cwd: deps.cwd,
            signal: controller.signal,
            ...(deps.agent === undefined ? {} : { agent: deps.agent }),
          })
          if (result.output !== '') handle.append('stdout', result.output)
          const detail = result.timedOut
            ? 'command timed out'
            : result.exitCode === 0 ? undefined : `exit code ${result.exitCode ?? 'null'}`
          return {
            status: result.exitCode === 0 ? 'completed' : 'failed',
            exitCode: result.exitCode,
            ...(detail === undefined ? {} : { detail }),
          }
        },
      })
    } catch (error) {
      // 注册都失败：状态不动，错误原样上抛（不留下半启动的 attempt）。
      throw new Error(`task "${id}" failed to start: ${messageOf(error)}`)
    }
    const runningAttempt: TaskAttempt = Object.freeze({
      attempt,
      status: 'running',
      jobId: job.id,
      startedAt,
    })
    const next: TaskRecord = Object.freeze({
      ...task,
      status: 'running',
      attempts: attempt,
      history: Object.freeze([...task.history, runningAttempt]),
      jobId: job.id,
      updatedAt: startedAt,
      error: undefined,
      result: undefined,
    })
    await this.commit(operation === 'start' ? 'task/started' : 'task/retried', next)
    this.#runners.set(task.id, { jobs, service: deps.ownerService })
    this.#jobTasks.set(job.id, task.id)
    this.#cancelled.delete(task.id)
    const early = this.#earlySettled.get(job.id)
    if (early !== undefined) {
      this.#earlySettled.delete(job.id)
      this.#applySettled(task.id, early)
    }
    return this.tasks.get(task.id)!
  }

  /**
   * 取消一个任务：pending 直接取消；running 通过 jobs.kill 等待结算。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @returns 取消后的任务。
   */
  async cancel(id: string, owner: string | undefined): Promise<TaskRecord> {
    const task = this.get(id, owner)
    if (task === undefined) throw new Error(`unknown or not visible task "${id}"`)
    if (task.owner !== undefined && task.owner !== owner) throw new Error(`task "${id}" belongs to another session`)
    if (task.status === 'pending') {
      const next: TaskRecord = Object.freeze({
        ...task,
        status: 'cancelled',
        updatedAt: Date.now(),
        error: 'cancelled before it started',
      })
      return await this.commit('task/cancelled', next)
    }
    if (task.status !== 'running') {
      throw new Error(`task "${id}" is ${task.status}; only pending or running tasks can cancel`)
    }
    const runner = this.#runners.get(id)
    const jobId = task.jobId
    if (runner === undefined || jobId === undefined) {
      const next: TaskRecord = Object.freeze({
        ...task,
        status: 'interrupted',
        updatedAt: Date.now(),
        error: 'owning harness is gone; not retried',
        history: this.finishHistory(task, 'interrupted', 'owning harness is gone; not retried'),
      })
      return await this.commit('task/interrupted', next)
    }
    this.#cancelled.add(id)
    await runner.jobs.kill(jobId, task.owner ?? owner, 'cancelled by the user')
    const settled = this.tasks.get(id)!
    if (settled.status === 'running') {
      // 结算事件没到达（例如另一个 harness 的监听已释放）：直接落 cancelled。
      return await this.finish(id, 'cancelled', 'cancelled by the user')
    }
    return settled
  }

  /**
   * 处理 `jobs/settled`：把 job 结果写回任务。
   * @param job - 已结算的 job 视图。
   */
  handleSettled(job: JobView): void {
    const taskId = this.#jobTasks.get(job.id)
    if (taskId === undefined) {
      this.#earlySettled.set(job.id, job)
      return
    }
    this.#applySettled(taskId, job)
  }

  /**
   * 把一个 job 的结算写回任务（同步查询内存状态，异步落 journal）。
   * @param taskId - 任务 id。
   * @param job - job 视图。
   */
  #applySettled(taskId: string, job: JobViewLike): void {
    const task = this.tasks.get(taskId)
    this.#jobTasks.delete(job.id)
    if (task === undefined) {
      this.#runners.delete(taskId)
      return
    }
    const cancelled = this.#cancelled.delete(taskId)
    const result = this.#resultOf(taskId, job)
    this.#runners.delete(taskId)
    if (task.status !== 'running') return
    // journal 写失败不能让进程崩：状态保留在内存，失败写 stderr 供排查。
    const settle = (status: 'completed' | 'failed' | 'interrupted' | 'cancelled', error?: string): void => {
      void this.finish(taskId, status, error, result).catch((failure: unknown) => {
        process.stderr.write(`tasks: failed to persist settlement for "${taskId}": ${failure instanceof Error ? failure.message : String(failure)}\n`)
      })
    }
    if (job.status === 'completed' && !cancelled) {
      settle('completed')
      return
    }
    if (job.status === 'killed') {
      const error = job.detail ?? (cancelled ? 'cancelled by the user' : 'job was killed')
      settle(cancelled ? 'cancelled' : 'interrupted', error)
      return
    }
    const error = job.detail ?? `job ended ${job.status}${job.exitCode === undefined ? '' : ` (exit ${String(job.exitCode)})`}`
    settle('failed', error)
  }

  /**
   * 取 job 输出尾部作为结果摘要。
   * @param taskId - 任务 id。
   * @param job - job 视图。
   * @returns 摘要；不可用时 undefined。
   */
  #resultOf(taskId: string, job: JobViewLike): string | undefined {
    const runner = this.#runners.get(taskId)
    try {
      const read = runner?.jobs.readAt?.(job.id, job.owner, 0)
      return read === undefined ? undefined : summarizeOutput(read.output)
    } catch {
      return undefined
    }
  }

  /**
   * 结束一个 attempt 并落 journal。
   * @param id - 任务 id。
   * @param status - 终态。
   * @param error - 失败/中断原因。
   * @param result - 结果摘要。
   * @returns 终态任务。
   */
  async finish(id: string, status: 'completed' | 'failed' | 'interrupted' | 'cancelled', error?: string, result?: string): Promise<TaskRecord> {
    const pending = this.#finishes.get(id)
    if (pending !== undefined) return await pending
    const task = this.tasks.get(id)
    if (task === undefined) throw new Error(`unknown task "${id}"`)
    if (task.status !== 'running') return task
    const promise = this.#finishRecord(task, status, error, result)
    this.#finishes.set(id, promise)
    try {
      return await promise
    } finally {
      this.#finishes.delete(id)
    }
  }

  /**
   * `finish()` 的实际写入；同一任务同一时刻只有一条在写。
   * @param task - 启动中的任务快照。
   * @param status - 终态。
   * @param error - 原因。
   * @param result - 结果摘要。
   * @returns 终态任务。
   */
  async #finishRecord(task: TaskRecord, status: 'completed' | 'failed' | 'interrupted' | 'cancelled', error?: string, result?: string): Promise<TaskRecord> {
    const next: TaskRecord = Object.freeze({
      ...task,
      status,
      updatedAt: Date.now(),
      ...(error === undefined ? {} : { error }),
      ...(result === undefined ? {} : { result }),
      history: this.finishHistory(task, status, error, result),
    })
    const type: TaskEventType = status === 'completed' || status === 'failed'
      ? 'task/finished'
      : status === 'cancelled' ? 'task/cancelled' : 'task/interrupted'
    return await this.commit(type, next)
  }

  /**
   * 把最后一个 running attempt 收尾。
   * @param task - 任务。
   * @param status - 终态。
   * @param error - 原因。
   * @param result - 结果摘要。
   * @returns 新 history。
   */
  finishHistory(
    task: TaskRecord,
    status: 'completed' | 'failed' | 'interrupted' | 'cancelled',
    error?: string,
    result?: string,
  ): readonly TaskAttempt[] {
    const endedAt = Date.now()
    return Object.freeze(task.history.map((attempt) => attempt.status === 'running'
      ? Object.freeze({
        ...attempt,
        status,
        endedAt,
        ...(error === undefined ? {} : { error }),
        ...(result === undefined ? {} : { result }),
      })
      : attempt))
  }

  /**
   * 一个 harness 释放：把它启动且仍在跑的 job 对应的任务标成 interrupted（job 会被
   * jobs 的 teardown 杀掉，不自动重跑）。
   * @param service - 正在释放的 TaskService。
   */
  async detach(service: TaskService): Promise<void> {
    const owned = [...this.#runners.entries()].filter(([, runner]) => runner.service === service)
    for (const [taskId] of owned) {
      this.#runners.delete(taskId)
      const task = this.tasks.get(taskId)
      if (task === undefined || task.status !== 'running') continue
      await this.finish(taskId, 'interrupted', 'harness disposed before the task finished; not retried')
      if (task.jobId !== undefined) this.#jobTasks.delete(task.jobId)
    }
  }
}

/**
 * 取或建一个 home 的进程内 store；新建的那个负责「重启中断」处理。
 * @param home - harness home。
 * @returns store。
 */
function acquireStore(home: string): TaskStore {
  const key = resolve(home)
  const existing = stores.get(key)
  if (existing !== undefined) {
    existing.acquire()
    return existing
  }
  const store = new TaskStore(key)
  store.acquire()
  stores.set(key, store)
  return store
}

/**
 * 可跨重启的任务库服务：`ctx.tasks`。
 *
 * 所有状态在 journal 与进程内共享 store；方法里的 owner 由调用上下文给出，服务不
 * 信任模型伪造。
 */
export class TaskService extends Service {
  private readonly store: TaskStore
  private readonly cwd: string
  private readonly readyPromise: Promise<void>
  private readonly offSettled: () => void
  private disposed = false

  /**
   * @param ctx - 拥有该服务的 context。
   * @param options - home 与 shell 任务的工作目录。
   */
  constructor(ctx: Context, options: TaskStoreOptions) {
    super(ctx, 'tasks')
    this.cwd = resolve(options.cwd)
    this.store = acquireStore(options.home)
    this.readyPromise = this.store.ready()
    this.readyPromise.catch(() => {})
    this.offSettled = this.ctx.on('jobs/settled', (job) => {
      this.store.handleSettled(job)
    })
    this.ctx.effect(() => async () => {
      if (this.disposed) return
      this.disposed = true
      this.offSettled()
      await this.store.detach(this)
      this.store.release()
    }, 'tasks.dispose()')
  }

  /** 等待 journal 加载完成；坏 journal 在这里抛出。 */
  async ready(): Promise<void> {
    await this.readyPromise
  }

  /**
   * 建一条 pending 任务。
   * @param input - 标题、指令、类型与 owner。
   * @returns 新任务。
   */
  async create(input: {
    readonly title: string
    readonly instruction: string
    readonly kind?: string
    readonly owner?: string
  }): Promise<TaskRecord> {
    await this.ready()
    return await this.store.create(input)
  }

  /**
   * 列出调用方可见的任务。
   * @param owner - 调用方会话 id。
   * @returns 任务列表。
   */
  async list(owner?: string): Promise<readonly TaskRecord[]> {
    await this.ready()
    return this.store.list(owner)
  }

  /**
   * 取一个可见任务。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @returns 任务；不存在或不可见时为 undefined。
   */
  async get(id: string, owner?: string): Promise<TaskRecord | undefined> {
    await this.ready()
    if (!TASK_ID_PATTERN.test(id)) return undefined
    return this.store.get(id, owner)
  }

  /**
   * 启动 pending 任务；执行交给 `ctx.jobs`。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @param agent - 可选调用方 agent（per-agent sandbox）。
   * @param approve - 可选审批（模型工具路径）；省略时是程序/HTTP 调用。
   * @returns 启动后的任务。
   */
  async start(
    id: string,
    owner?: string,
    agent?: Agent,
    approve?: (instruction: string) => Promise<void>,
  ): Promise<TaskRecord> {
    await this.ready()
    const deps = this.deps(agent, approve)
    return await this.store.start(id, owner, deps, 'start')
  }

  /**
   * 显式重试一个失败/中断/取消的任务：attempts+1，旧记录保留。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @param agent - 可选调用方 agent。
   * @param approve - 可选审批（模型工具路径）；省略时是程序/HTTP 调用。
   * @returns 启动后的任务。
   */
  async retry(
    id: string,
    owner?: string,
    agent?: Agent,
    approve?: (instruction: string) => Promise<void>,
  ): Promise<TaskRecord> {
    await this.ready()
    const deps = this.deps(agent, approve)
    return await this.store.start(id, owner, deps, 'retry')
  }

  /**
   * 取消 pending 或 running 任务。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @returns 取消后的任务。
   */
  async cancel(id: string, owner?: string): Promise<TaskRecord> {
    await this.ready()
    return await this.store.cancel(id, owner)
  }

  /**
   * 组装启动依赖。
   * @param owner - 调用方会话 id，仅用于 runner 归属。
   * @param agent - 可选调用方 agent。
   * @returns jobs/shell/cwd/agent。
   */
  private deps(
    agent: Agent | undefined,
    approve: ((instruction: string) => Promise<void>) | undefined,
  ): StartDeps & { readonly ownerService: TaskService } {
    return {
      jobs: this.ctx.get('jobs') as JobsLike | undefined,
      shell: this.ctx.get('shell') as ShellService | undefined,
      cwd: this.cwd,
      ...(agent === undefined ? {} : { agent }),
      ...(approve === undefined ? {} : { approve }),
      ownerService: this,
    }
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `@new-harness/tasks` 提供的持久任务库。 */
    tasks: TaskService
  }
}

/**
 * 从工具/HTTP 上下文解析调用方会话 id。
 * @param context - 工具执行上下文。
 * @returns 会话 id；没有 agent 或没有 sessionId 时 undefined。
 */
function ownerOf(context: { readonly agent?: Agent }): string | undefined {
  return context.agent?.sessionId
}

/**
 * 挂载持久任务库与工具。
 *
 * 注册 `ctx.tasks` 并声明 `task_create` / `task_list` / `task_start` / `task_retry` /
 * `task_cancel`；同一 context 只能挂一次。任务执行需要 `ctx.jobs`，shell 执行需要
 * `ctx.shell`（缺 shell 时该 attempt 以失败结算，不裸跑）。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - home 与工作目录。
 * @returns 移除工具的 disposer。
 */
export async function mountTaskTools(ctx: Context, options: TaskMountOptions): Promise<() => void> {
  const service = new TaskService(ctx, options)
  await service.ready()
  const approval = options.approval ?? (ctx as { readonly approval?: TaskApprovalLike }).approval
  /**
   * 造一个工具路径的审批函数；与 `job_start` 同语义：没有 provider 就失败关闭。
   * @param tool - 发起审批的工具名。
   * @returns 审批函数。
   */
  const approverFor = (tool: string): (instruction: string) => Promise<void> =>
    async (instruction: string): Promise<void> => {
      if (options.approve !== undefined) {
        const allowed = await options.approve({ command: instruction, cwd: options.cwd })
        if (!allowed) throw new Error(`${tool} rejected by policy; task stays pending`)
        return
      }
      if (approval === undefined) {
        throw new Error(`${tool} rejected: no approval provider mounted; task stays pending`)
      }
      const allowed = await approval.decide({ kind: 'command', command: instruction, cwd: options.cwd, tool })
      if (!allowed) throw new Error(`${tool} rejected by policy; task stays pending`)
    }
  const disposers: Array<() => void> = []
  const createTool: ToolDefinition = {
    name: 'task_create',
    description: 'Create a durable task (pending). It survives restarts; task_start executes it through the background job registry.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        instruction: { type: 'string' },
        kind: { type: 'string' },
      },
      required: ['title', 'instruction'],
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (!isRecord(input)) throw new Error('input must be an object')
      const task = await service.create({
        title: input.title as string,
        instruction: input.instruction as string,
        ...(input.kind === undefined ? {} : { kind: input.kind as string }),
        ...(ownerOf(context) === undefined ? {} : { owner: ownerOf(context)! }),
      })
      return { content: JSON.stringify(task, null, 2) }
    },
  }
  const listTool: ToolDefinition = {
    name: 'task_list',
    description: 'List durable tasks visible to this session, newest update first.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async (input, context): Promise<ToolResult> => {
      if (!isRecord(input)) throw new Error('input must be an object')
      const tasks = await service.list(ownerOf(context))
      return { content: tasks.length === 0 ? '(no tasks)' : tasks.map(formatTask).join('\n') }
    },
  }
  const startTool: ToolDefinition = {
    name: 'task_start',
    description: 'Start a pending durable task as a background job. Returns immediately with status running; check task_list for the outcome.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (!isRecord(input)) throw new Error('input must be an object')
      const task = await service.start(input.id as string, ownerOf(context), context.agent, approverFor('task_start'))
      return { content: JSON.stringify(task, null, 2) }
    },
  }
  const retryTool: ToolDefinition = {
    name: 'task_retry',
    description: 'Start a new attempt for a failed, interrupted or cancelled task. The previous attempt is kept; attempts increases by one.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (!isRecord(input)) throw new Error('input must be an object')
      const task = await service.retry(input.id as string, ownerOf(context), context.agent, approverFor('task_retry'))
      return { content: JSON.stringify(task, null, 2) }
    },
  }
  const cancelTool: ToolDefinition = {
    name: 'task_cancel',
    description: 'Cancel a pending or running durable task; a running task is stopped through the background job registry.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (!isRecord(input)) throw new Error('input must be an object')
      const task = await service.cancel(input.id as string, ownerOf(context))
      return { content: JSON.stringify(task, null, 2) }
    },
  }
  for (const tool of [createTool, listTool, startTool, retryTool, cancelTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
