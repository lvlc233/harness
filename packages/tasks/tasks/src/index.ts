/**
 * 可跨重启的任务库：把持久任务的生命周期记进 `<home>/tasks/tasks.jsonl`，执行交给
 * 现有 `ctx.jobs`（本包不改 jobs 内部），job 结算回写状态。持久 task 是产品对象，
 * job 只是它的一次 attempt：`attempts` 与 `history` 按 attempt 递增，旧 attempt 永远
 * 保留；重启时把仍为 running 的任务标成 interrupted 并写明原因，绝不自动重跑；
 * `task_retry` 才会显式开始下一次 attempt。
 *
 * 设计取舍：
 * - 一个 home 一个进程内共享的 Store：Web 宿主同时打开多个会话 harness 时不会把
 *   别人正在跑的任务误判为中断；新进程拿到同一个 home 时才做「重启中断」。
 * - journal 是 append-only 的完整快照行（`type` + `task`），最后一条生效；坏行带
 *   文件与行号报错，不跳过。
 * - 每次写转换都先拿 `<journal>.lock` 跨进程锁，再合并磁盘上的最新快照，最后追加
 *   一行；两个进程不会各自拿旧内存覆盖对方的转换。`<home>/tasks/owners/<pid>.json`
 *   标记活着的进程，只有确认没有同 home 的活进程时才做重启中断判定。
 * - 执行只支持 `kind: 'shell'`（v1）：job 的生产方调 `ctx.shell.run()`，所以沙箱
 *   仍由 shell provider 把关；start 是显式授权，不像 `job_start` 那样逐条问审批。
 *
 * @module @new-harness/tasks
 */

import { appendFile, mkdir, readFile, readdir, stat, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { Agent } from '@new-harness/agent'
import type { JobHandle, JobRunResult, JobSpec, JobView } from '@new-harness/jobs'
import type { ShellResult, ShellService } from '@new-harness/shell'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'
import { withFileLock, writeFileAtomic } from '@new-harness/atomic-write'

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

/** 进程重启后中断任务的原因。 */
const RESTART_REASON = 'process restarted before the job finished; not retried'

/** harness 释放时中断任务的原因。 */
const DISPOSE_REASON = 'harness disposed before the task finished; not retried'

/** journal 跨进程锁的等待上限；写事务都很短，超过就是异常。 */
const JOURNAL_LOCK_WAIT_MS = 5_000

/** 存活标记目录（相对 `<home>/tasks`）。 */
const OWNERS_DIRECTORY = 'owners'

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
 * 判断一个 PID 是否仍然活着；EPERM 表示存在但不可探测，按活着处理。
 * @param pid - 进程 id。
 * @returns 活着时为 true。
 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * 本进程的启动时刻（epoch 毫秒），写进存活标记。
 * @returns 启动时刻。
 */
function processStartedAt(): number {
  return Date.now() - process.uptime() * 1_000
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
  /** `<home>/tasks`。 */
  readonly directory: string
  /** `<home>/tasks/owners`：活进程标记目录。 */
  readonly ownersDirectory: string
  readonly tasks = new Map<string, TaskRecord>()
  readonly key: string
  readonly #ready: Promise<void>
  #references = 0
  /** 写事务串行链：同一进程内先排队，再拿跨进程锁。 */
  #chain: Promise<void> = Promise.resolve()
  /** 是否已经做过「已死进程」中断判定；看到活进程会重置，等它死后再判一次。 */
  #swept = false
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
    this.directory = join(this.home, 'tasks')
    this.ownersDirectory = join(this.directory, OWNERS_DIRECTORY)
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

  /** 释放一个引用；归零时从进程内注册表移除并撤掉本进程的存活标记。 */
  async release(): Promise<void> {
    this.#references -= 1
    if (this.#references > 0) return
    if (stores.get(this.key) === this) stores.delete(this.key)
    await unlink(join(this.ownersDirectory, `${process.pid}.json`)).catch(() => {})
  }

  /** 读 journal，并在没有同 home 活进程时把上一次留下的 running 标成 interrupted。 */
  async load(): Promise<void> {
    const info = await stat(this.file).catch(() => undefined)
    if (info === undefined) return
    await this.#locked(async () => {
      await this.#refreshLocked()
    })
  }

  /**
   * 拿 journal 跨进程锁后运行一段快操作；同一进程内的写事务先按 `#chain` 排队，
   * 免得自相争抢锁文件。
   * @param body - 持锁期间执行的操作。
   * @returns 操作结果。
   */
  async #locked<T>(body: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(async () => {
      await mkdir(this.directory, { recursive: true })
      return await withFileLock(this.file, { waitMs: JOURNAL_LOCK_WAIT_MS }, body)
    })
    this.#chain = run.then(() => undefined, () => undefined)
    return await run
  }

  /**
   * 一次写事务：持锁 → 合并磁盘最新快照 → 跑调用方的转换。
   * @param body - 在最新状态上执行的转换。
   * @returns 转换结果。
   */
  async #transaction<T>(body: () => Promise<T>): Promise<T> {
    return await this.#locked(async () => {
      await this.#refreshLocked()
      return await body()
    })
  }

  /** 合并磁盘快照，并在「当前没有同 home 活进程」时补一次重启中断判定。 */
  async #refreshLocked(): Promise<void> {
    await this.#mergeFromDisk()
    const peers = await this.#livePeer()
    if (peers.live) {
      // 同 home 还有活进程：它可能正跑着任务，这一轮不做重启中断判定。
      this.#swept = false
      return
    }
    // 清掉过死进程的标记说明「上次查看之后有进程消失」：即使本进程已经扫过，
    // 也要再扫一次，别让那个进程留下的 running 永远停在 running。
    if (this.#swept && peers.removed === 0) return
    await this.#interruptRunning(RESTART_REASON)
    this.#swept = true
  }

  /** 用磁盘上的最后快照覆盖内存状态（journal 是唯一持久事实）。 */
  async #mergeFromDisk(): Promise<void> {
    const snapshot = await readTaskJournal(this.home)
    for (const task of snapshot.tasks) this.tasks.set(task.id, task)
  }

  /**
   * 扫存活标记目录：别的活进程存在时 `live` 为 true，并清掉死进程留下的标记
   * （`removed` 是清掉的个数，用来判断「上次查看之后有进程消失」）。
   * @returns 活 peer 是否存在、清掉了几个死标记。
   */
  async #livePeer(): Promise<{ readonly live: boolean; readonly removed: number }> {
    let names: string[]
    try {
      names = await readdir(this.ownersDirectory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { live: false, removed: 0 }
      throw error
    }
    let live = false
    let removed = 0
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const path = join(this.ownersDirectory, name)
      const pid = Number(name.slice(0, -'.json'.length))
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        if (await unlink(path).then(() => true, () => false)) removed += 1
        continue
      }
      if (pid === process.pid) continue
      if (pidAlive(pid)) {
        live = true
        continue
      }
      if (await unlink(path).then(() => true, () => false)) removed += 1
    }
    return { live, removed }
  }

  /** 写下本进程的存活标记；起 attempt 之前调用，让别的进程别把 running 当残留。 */
  async #markAlive(): Promise<void> {
    await mkdir(this.ownersDirectory, { recursive: true })
    await writeFileAtomic(
      join(this.ownersDirectory, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, startedAt: processStartedAt() }),
      { permissions: 0o600 },
    )
  }

  /**
   * 把没有本地 runner 的 running 任务标成 interrupted，并逐行追加进 journal；
   * 调用方必须已经持有 journal 锁。
   * @param reason - 中断原因。
   */
  async #interruptRunning(reason: string): Promise<void> {
    for (const task of [...this.tasks.values()]) {
      if (task.status !== 'running' || this.#runners.has(task.id)) continue
      const now = Date.now()
      const next: TaskRecord = Object.freeze({
        ...task,
        status: 'interrupted',
        history: Object.freeze(task.history.map((attempt) => attempt.status === 'running'
          ? Object.freeze({ ...attempt, status: 'interrupted' as const, endedAt: now, error: reason })
          : attempt)),
        updatedAt: now,
        error: reason,
      })
      await this.#appendLine('task/interrupted', next)
      this.tasks.set(next.id, next)
    }
  }

  /**
   * 追一行 journal；调用方必须已经持有 journal 锁。
   * @param type - 事件类型。
   * @param task - 当前完整快照。
   */
  async #appendLine(type: TaskEventType, task: TaskRecord): Promise<void> {
    const entry: TaskJournalEntry = Object.freeze({ type, at: task.updatedAt, task })
    await appendFile(this.file, `${JSON.stringify(entry)}\n`, 'utf8')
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
   * 取一个可见任务，不可见就报错；不可见与不存在用同一条消息，不泄漏别人的 id。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @returns 任务。
   */
  #require(id: string, owner: string | undefined): TaskRecord {
    const task = this.get(id, owner)
    if (task === undefined) throw new Error(`unknown or not visible task "${id}"`)
    return task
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
    return await this.#transaction(async () => {
      await this.#appendLine('task/created', task)
      this.tasks.set(task.id, task)
      return task
    })
  }

  /**
   * 校验一次 start/retry 的起始状态。
   * @param task - 当前任务快照。
   * @param operation - `start` 或 `retry`。
   */
  #assertStartable(task: TaskRecord, operation: 'start' | 'retry'): void {
    if (operation === 'start' && task.status !== 'pending') {
      throw new Error(`task "${task.id}" is ${task.status}; only pending tasks can start`)
    }
    if (operation === 'retry' && task.status !== 'failed' && task.status !== 'interrupted' && task.status !== 'cancelled') {
      throw new Error(`task "${task.id}" is ${task.status}; retry needs a failed, interrupted or cancelled task`)
    }
  }

  /**
   * 启动一次 attempt：pending → running，或 retry 从失败/中断/取消再开始。
   *
   * 状态校验在 journal 锁内基于磁盘最新快照完成；job 注册在锁外（生产方是异步的），
   * 注册成功后再次持锁写入，若期间状态被别的进程或请求改掉就停掉刚注册的 job，
   * 不留下没有 attempt 记录的裸 job。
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
    const expected = await this.#transaction(async () => {
      const task = this.#require(id, owner)
      this.#assertStartable(task, operation)
      // 先宣告本进程活着：这一行 running 不是崩溃残留。
      await this.#markAlive()
      return task
    })
    const jobs = deps.jobs
    if (jobs === undefined) throw new Error('task execution requires the jobs service (mount @new-harness/jobs first)')
    // 工具路径先审批：拒绝时任务保持 pending，不创建 job、不执行命令。
    // API 的 HTTP start 是用户显式操作，不传 approve，所以不走这里。
    if (deps.approve !== undefined) await deps.approve(expected.instruction)
    const startedAt = Date.now()
    let job: JobView
    try {
      job = await jobs.start({
        kind: 'shell',
        label: expected.title.slice(0, 120),
        ...(expected.owner === undefined ? {} : { owner: expected.owner }),
        tool: operation === 'start' ? 'task_start' : 'task_retry',
        run: async (handle: JobHandleLike): Promise<JobRunResult> => {
          const shell = deps.shell
          if (shell === undefined) return { status: 'failed', detail: 'no shell provider mounted; command not run' }
          const controller = new AbortController()
          handle.onCancel(() => {
            controller.abort()
          })
          const result: ShellResult = await shell.run({
            command: expected.instruction,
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
    try {
      await this.#transaction(async () => {
        const fresh = this.#require(id, owner)
        if (fresh.status !== expected.status || fresh.attempts !== expected.attempts) {
          throw new Error(
            `task "${id}" changed to ${fresh.status} before the attempt was recorded; the job was started and is being stopped`,
          )
        }
        const attempt = fresh.attempts + 1
        const runningAttempt: TaskAttempt = Object.freeze({
          attempt,
          status: 'running',
          jobId: job.id,
          startedAt,
        })
        const next: TaskRecord = Object.freeze({
          ...fresh,
          status: 'running',
          attempts: attempt,
          history: Object.freeze([...fresh.history, runningAttempt]),
          jobId: job.id,
          updatedAt: startedAt,
          error: undefined,
          result: undefined,
        })
        await this.#appendLine(operation === 'start' ? 'task/started' : 'task/retried', next)
        this.tasks.set(id, next)
        this.#runners.set(id, { jobs, service: deps.ownerService })
        this.#jobTasks.set(job.id, id)
        this.#cancelled.delete(id)
      })
    } catch (error) {
      // 状态没能落盘：停掉刚起的 job，任务保持原状态。
      await jobs.kill(job.id, expected.owner ?? owner, 'task attempt was not recorded').catch(() => {})
      this.#earlySettled.delete(job.id)
      throw error
    }
    const early = this.#earlySettled.get(job.id)
    if (early !== undefined) {
      this.#earlySettled.delete(job.id)
      this.#applySettled(id, early)
    }
    return this.tasks.get(id)!
  }

  /**
   * 取消一个任务：pending 直接取消；running 通过 jobs.kill 等待结算。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @returns 取消后的任务。
   */
  async cancel(id: string, owner: string | undefined): Promise<TaskRecord> {
    const task = await this.#transaction(async () => this.#require(id, owner))
    if (task.status === 'pending') {
      return await this.#transaction(async () => {
        const current = this.#require(id, owner)
        if (current.status !== 'pending') {
          throw new Error(`task "${id}" is ${current.status}; only pending or running tasks can cancel`)
        }
        const next: TaskRecord = Object.freeze({
          ...current,
          status: 'cancelled',
          updatedAt: Date.now(),
          error: 'cancelled before it started',
        })
        await this.#appendLine('task/cancelled', next)
        this.tasks.set(id, next)
        return next
      })
    }
    if (task.status !== 'running') {
      throw new Error(`task "${id}" is ${task.status}; only pending or running tasks can cancel`)
    }
    const runner = this.#runners.get(id)
    const jobId = task.jobId
    if (runner === undefined || jobId === undefined) {
      // 只有另一个进程在跑这个 attempt 时才会到这里；本进程停不了它的 job。
      throw new Error(
        `task "${id}" is running in another process; cancel it from the process that owns the attempt`,
      )
    }
    this.#cancelled.add(id)
    try {
      await runner.jobs.kill(jobId, task.owner ?? owner, 'cancelled by the user')
    } catch (error) {
      this.#cancelled.delete(id)
      throw error
    }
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
    if (task.status !== 'running') {
      this.#runners.delete(taskId)
      return
    }
    // journal 写失败不能让进程崩：状态保留在内存，失败写 stderr 供排查。
    // runner 等 finish 落盘后再删：中断判定会跳过还有本地 runner 的任务，避免
    // 「结算已经发生、终态还没写」的窗口被当成崩溃残留。
    const settle = (status: 'completed' | 'failed' | 'interrupted' | 'cancelled', error?: string): void => {
      void this.finish(taskId, status, error, result).then(
        () => {
          this.#runners.delete(taskId)
        },
        (failure: unknown) => {
          this.#runners.delete(taskId)
          process.stderr.write(`tasks: failed to persist settlement for "${taskId}": ${failure instanceof Error ? failure.message : String(failure)}\n`)
        },
      )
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
    const promise = this.#transaction(async () => {
      const task = this.tasks.get(id)
      if (task === undefined) throw new Error(`unknown task "${id}"`)
      if (task.status !== 'running') return task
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
      await this.#appendLine(type, next)
      this.tasks.set(id, next)
      return next
    })
    this.#finishes.set(id, promise)
    try {
      return await promise
    } finally {
      this.#finishes.delete(id)
    }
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
      const task = this.tasks.get(taskId)
      // runner 留到 finish 写完再删：中断判定会跳过还有本地 runner 的任务。
      if (task !== undefined && task.status === 'running') {
        await this.finish(taskId, 'interrupted', DISPOSE_REASON)
      }
      this.#runners.delete(taskId)
      if (task?.jobId !== undefined) this.#jobTasks.delete(task.jobId)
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
 * 持久 task 是产品对象，job 是它的一次 attempt；所有状态在 journal 与进程内共享
 * store 里，方法里的 owner 由调用上下文给出，服务不信任模型伪造。
 */
export class TaskService extends Service {
  private readonly store: TaskStore
  private readonly cwd: string
  private readonly readyPromise: Promise<void>
  private readonly offSettled: () => void
  private loaded = false
  private disposed = false

  /**
   * @param ctx - 拥有该服务的 context。
   * @param options - home 与 shell 任务的工作目录。
   */
  constructor(ctx: Context, options: TaskStoreOptions) {
    super(ctx, 'tasks')
    this.cwd = resolve(options.cwd)
    this.store = acquireStore(options.home)
    this.readyPromise = this.store.ready().then(() => {
      this.loaded = true
    })
    this.readyPromise.catch(() => {})
    this.offSettled = this.ctx.on('jobs/settled', (job) => {
      this.store.handleSettled(job)
    })
    this.ctx.effect(() => async () => {
      if (this.disposed) return
      this.disposed = true
      this.offSettled()
      await this.store.detach(this)
      await this.store.release()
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
   * 同步读当前已加载的任务快照。
   *
   * 只给装配完成后的派生方（例如状态目录）用：`mountTaskTools()` 已经在挂载时
   * 等过 `ready()`，之后的同步读拿到的是完整 journal；没等过就调用说明调用方
   * 用错了入口，直接报错，不把半份 journal 冒充成空列表。
   * @param owner - 调用方会话 id。
   * @returns 可见任务，按更新时间从新到旧。
   */
  listLoaded(owner?: string): readonly TaskRecord[] {
    if (!this.loaded) {
      throw new Error('task store is still loading; sync reads are only available after mountTaskTools()')
    }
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
   * @param approve - 可选审批函数。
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
