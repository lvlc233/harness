/**
 * CLI 的任务观察：把会话 record 里的 `job/start` / `job/end` 折叠成历史任务行，
 * 并为 chat REPL 提供实时注册表的只读/停止操作。
 *
 * 历史只来自日志：进程重启后输出环不存在，CLI 只报生命周期事实，不伪造输出。
 *
 * @module @new-harness/cli/jobs
 */

import type { Context } from 'cordis'
import type { RecordEvent } from '@new-harness/record'

/** 任务状态；`unknown` 表示日志里只有 job/start。 */
export type JobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed' | 'unknown'

/** 一个历史任务行。 */
export interface JobHistoryRow {
  /** 任务 id。 */
  readonly id: string
  /** 任务类型。 */
  readonly kind: string
  /** 一行标签。 */
  readonly label: string
  /** 启动时间。 */
  readonly startedAt: number
  /** 结算时间。 */
  readonly endedAt?: number
  /** 状态。 */
  readonly status: JobStatus
  /** 退出码。 */
  readonly exitCode?: number | null
  /** 结算说明。 */
  readonly detail?: string
}

/** 注册表里本 CLI 用到的只读投影。 */
export interface LiveJobView {
  /** 任务 id。 */
  readonly id: string
  /** 类型。 */
  readonly kind: string
  /** 标签。 */
  readonly label: string
  /** 状态。 */
  readonly status: Exclude<JobStatus, 'unknown'>
  /** 拥有会话。 */
  readonly owner?: string
  /** 退出码。 */
  readonly exitCode?: number | null
  /** 启动时间。 */
  readonly startedAt: number
  /** 结算时间。 */
  readonly endedAt?: number
  /** 输出字节数。 */
  readonly outputBytes: number
  /** 结算说明。 */
  readonly detail?: string
}

/** chat REPL 用到的注册表形状；由 `ctx.get('jobs')` 提供。 */
export interface JobsLike {
  /** 列出可见任务。 */
  list(owner?: string): readonly LiveJobView[]
  /** 取可见任务。 */
  get(id: string, owner?: string): LiveJobView | undefined
  /** 模型侧读取（推进游标）。 */
  read(id: string, owner?: string): {
    readonly job: LiveJobView
    readonly output: string
    readonly from: number
    readonly nextOffset: number
    readonly lostBytes: number
  }
  /** 按偏移读取（不消耗游标）。 */
  readAt(id: string, owner?: string, offset?: number): {
    readonly job: LiveJobView
    readonly output: string
    readonly from: number
    readonly nextOffset: number
    readonly lostBytes: number
  }
  /** 取消并等结算。 */
  kill(id: string, owner?: string, reason?: string): Promise<LiveJobView>
}

/**
 * 取 harness 的任务注册表；没有挂载时返回 undefined。
 * @param ctx - harness context。
 * @returns 注册表的最小形状或 undefined。
 */
export function liveJobsOf(ctx: Context): JobsLike | undefined {
  return ctx.get('jobs') as JobsLike | undefined
}

/**
 * 把会话事件折叠成历史任务（按启动时间从新到旧）。
 * @param events - 会话 record 事件。
 * @returns 历史任务行。
 */
export function foldJobHistory(events: readonly RecordEvent[]): JobHistoryRow[] {
  const rows = new Map<string, JobHistoryRow>()
  for (const event of events) {
    const data = event.data as Record<string, unknown>
    if (event.type === 'job/start') {
      if (typeof data.id !== 'string' || typeof data.kind !== 'string' || typeof data.label !== 'string') continue
      rows.set(data.id, {
        id: data.id,
        kind: data.kind,
        label: data.label,
        startedAt: typeof data.startedAt === 'number' ? data.startedAt : event.time,
        status: 'unknown',
      })
      continue
    }
    if (event.type !== 'job/end') continue
    if (typeof data.id !== 'string') continue
    const current = rows.get(data.id)
    if (current === undefined) continue
    rows.set(data.id, {
      ...current,
      status: data.status === 'completed' || data.status === 'killed' || data.status === 'failed'
        ? data.status
        : 'unknown',
      ...(typeof data.exitCode === 'number' || data.exitCode === null ? { exitCode: data.exitCode } : {}),
      ...(typeof data.endedAt === 'number' ? { endedAt: data.endedAt } : {}),
      ...(typeof data.detail === 'string' ? { detail: data.detail } : {}),
    })
  }
  return [...rows.values()].sort((left, right) => right.startedAt - left.startedAt)
}

/**
 * 把历史任务渲染成一行一条的文本。
 * @param rows - 历史任务行。
 * @returns 多行文本。
 */
export function renderJobHistory(rows: readonly JobHistoryRow[]): string {
  if (rows.length === 0) return '(no jobs)\n'
  return rows.map((row) => {
    const started = new Date(row.startedAt).toISOString().replace('T', ' ').slice(0, 19)
    const ended = row.endedAt === undefined ? '-' : new Date(row.endedAt).toISOString().replace('T', ' ').slice(0, 19)
    const exit = row.exitCode === undefined || row.exitCode === null ? '' : ` exit=${row.exitCode}`
    const detail = row.detail === undefined ? '' : `  ${row.detail}`
    return `${started}  ${ended}  ${row.status.padEnd(9)} ${row.id}  ${row.kind}  ${row.label}${exit}${detail}\n`
  }).join('')
}

/**
 * 把实时任务渲染成一行一条的文本。
 * @param jobs - 实时任务投影。
 * @returns 多行文本。
 */
export function renderLiveJobs(jobs: readonly LiveJobView[]): string {
  if (jobs.length === 0) return '(no jobs)\n'
  return jobs.map((job) => {
    const started = new Date(job.startedAt).toISOString().replace('T', ' ').slice(0, 19)
    const owner = job.owner === undefined ? 'unowned' : job.owner
    const bytes = `${job.outputBytes}B`
    const detail = job.detail === undefined ? '' : `  ${job.detail}`
    return `${job.id}  ${job.status.padEnd(9)} ${job.kind}  ${bytes}  owner=${owner}  ${started}  ${job.label}${detail}\n`
  }).join('')
}
