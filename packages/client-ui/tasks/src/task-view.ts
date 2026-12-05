/**
 * 任务页的展示模型与纯函数。
 *
 * 这一页有两种不同对象，不能混为一谈：
 * - 持久任务（tasks）：`<home>/tasks/tasks.jsonl` 里的任务记录，跨重启保留，
 *   有 attempt 历史，状态是 pending/running/completed/failed/interrupted/cancelled；
 * - 后台进程（jobs）：只在宿主进程内运行的进程，结算后只在本会话记录里留生命周期
 *   事实，输出环重启即丢。
 *
 * 这里不请求数据；`TasksView` 从 core 数据层取到后映射成本文件的形状。
 *
 * @module @new-harness/client-ui-tasks/task-view
 */

/** 持久任务状态。 */
export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled'

/** 一次 attempt 的事实。 */
export interface TaskAttemptView {
  /** 1-based 序号。 */
  readonly attempt: number
  /** 这次 attempt 的状态。 */
  readonly status: string
  /** 交给 jobs 的 job id。 */
  readonly jobId?: string
  /** 启动时间。 */
  readonly startedAt?: number
  /** 结束时间。 */
  readonly endedAt?: number
  /** 失败/中断原因。 */
  readonly error?: string
  /** 结果摘要。 */
  readonly result?: string
}

/** 持久任务的一行。 */
export interface TaskViewRow {
  /** 任务 id。 */
  readonly id: string
  /** 类型（v1 只有 shell）。 */
  readonly kind: string
  /** 一行标题。 */
  readonly title: string
  /** 执行指令。 */
  readonly instruction: string
  /** 当前状态。 */
  readonly status: TaskStatus
  /** 已开始的 attempt 数。 */
  readonly attempts: number
  /** attempt 历史。 */
  readonly history: readonly TaskAttemptView[]
  /** 创建它的会话。 */
  readonly owner?: string
  /** 创建时间。 */
  readonly createdAt: number
  /** 最近状态变化时间。 */
  readonly updatedAt: number
  /** 当前或最近 job id。 */
  readonly jobId?: string
  /** 失败/中断原因。 */
  readonly error?: string
  /** 结果摘要。 */
  readonly result?: string
}

/** 任务页要展示的状态统计；全部由真实行算出。 */
export interface TaskCounts {
  /** 运行中。 */
  readonly running: number
  /** 等待启动。 */
  readonly pending: number
  /** 失败或中断。 */
  readonly failed: number
  /** 已完成。 */
  readonly completed: number
}

/**
 * 统计各类任务数。
 * @param tasks - 任务行。
 * @returns 统计。
 */
export function taskCounts(tasks: readonly TaskViewRow[]): TaskCounts {
  let running = 0
  let pending = 0
  let failed = 0
  let completed = 0
  for (const task of tasks) {
    if (task.status === 'running') running += 1
    else if (task.status === 'pending') pending += 1
    else if (task.status === 'failed' || task.status === 'interrupted') failed += 1
    else if (task.status === 'completed') completed += 1
  }
  return { running, pending, failed, completed }
}

/**
 * 状态的中文标签；未知状态原样返回，不假装完成。
 * @param status - 任务状态。
 * @returns 标签。
 */
export function taskStatusLabel(status: string): string {
  if (status === 'pending') return '等待启动'
  if (status === 'running') return '运行中'
  if (status === 'completed') return '已完成'
  if (status === 'failed') return '失败'
  if (status === 'interrupted') return '已中断'
  if (status === 'cancelled') return '已取消'
  return status
}

/**
 * 状态 chip 的色调，用现有 chip tone。
 * @param status - 任务状态。
 * @returns chip 的 `data-tone`。
 */
export function taskStatusTone(status: string): string {
  if (status === 'running') return 'info'
  if (status === 'completed') return 'success'
  if (status === 'failed') return 'danger'
  if (status === 'interrupted' || status === 'cancelled') return 'warning'
  return 'accent'
}

/**
 * 卡片 `data-status`，只映射 job-card 已有的 CSS 分支。
 * @param status - 任务状态。
 * @returns `data-status` 值。
 */
export function taskCardStatus(status: string): string {
  if (status === 'running') return 'running'
  if (status === 'failed' || status === 'interrupted') return 'failed'
  if (status === 'pending') return 'queued'
  return 'completed'
}

/** 某状态下可用的动作。 */
export interface TaskActions {
  /** 可启动。 */
  readonly start: boolean
  /** 可重试。 */
  readonly retry: boolean
  /** 可取消。 */
  readonly cancel: boolean
}

/**
 * 由状态推出可用动作；和后端的合法转移保持一致（不提供就禁用，不伪造）。
 * @param status - 任务状态。
 * @returns 可用动作。
 */
export function taskActions(status: string): TaskActions {
  if (status === 'pending') return { start: true, retry: false, cancel: true }
  if (status === 'running') return { start: false, retry: false, cancel: true }
  if (status === 'failed' || status === 'interrupted' || status === 'cancelled') {
    return { start: false, retry: true, cancel: false }
  }
  return { start: false, retry: false, cancel: false }
}
