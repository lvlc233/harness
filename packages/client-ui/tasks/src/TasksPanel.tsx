/**
 * 任务页的纯展示组件：持久任务（tasks）与后台进程（jobs）分两个 tab。
 *
 * 数据与动作全部来自 props；组件自己只保存 tab、展开行、输出弹窗与当前时间这类
 * 局部状态。`TasksView` 负责接 core 数据层与轮询。
 *
 * @module @new-harness/client-ui-tasks/TasksPanel
 */

import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  Download,
  History,
  ListChecks,
  Loader2,
  RefreshCw,
  Square,
  TerminalSquare,
  X,
  Zap,
} from 'lucide-react'
import { compactNumber, downloadText, formatDurationMs, relativeTime, statusLabel } from '@new-harness/client-ui-core/format'
import type { Job, JobOutput, JobStatus } from '@new-harness/client-ui-core/types'
import { Modal } from '@new-harness/client-ui-kit/Modal'
import { taskActions, taskCardStatus, taskCounts, taskStatusLabel, taskStatusTone } from './task-view.ts'
import type { TaskViewRow } from './task-view.ts'

/** 任务页两个 tab。 */
type TasksTab = 'tasks' | 'jobs'

/** 任务页展示组件的属性。 */
export interface TasksPanelProps {
  /** 持久任务。 */
  readonly tasks: readonly TaskViewRow[]
  /** 持久任务是否在读取中。 */
  readonly tasksLoading: boolean
  /** 持久任务读取失败原因。 */
  readonly tasksError?: string
  /** 后端是否挂载了持久任务库；false 时是事实，不是空列表。 */
  readonly tasksAvailable: boolean
  /** 后台进程。 */
  readonly jobs: readonly Job[]
  /** 后台进程是否在读取中。 */
  readonly jobsLoading: boolean
  /** 后台进程读取失败原因。 */
  readonly jobsError?: string
  /** 正在执行的动作键，例如 `start:<id>`、`kill:<id>`。 */
  readonly busyKey?: string
  /** 最近一次动作失败的原因。 */
  readonly actionError?: string
  /** 刷新两个列表。 */
  readonly onRefresh: () => void
  /** 启动一个 pending 任务。 */
  readonly onStartTask: (id: string) => void
  /** 重试一个 failed/interrupted/cancelled 任务。 */
  readonly onRetryTask: (id: string) => void
  /** 取消一个 pending/running 任务。 */
  readonly onCancelTask: (id: string) => void
  /** 停止一个后台进程。 */
  readonly onKillJob: (id: string) => void
  /** 按绝对字节偏移读取后台进程输出。 */
  readonly onReadJobOutput: (id: string, offset?: number) => Promise<JobOutput>
  /** 导出 CSV 后的提示回调。 */
  readonly onNotify?: (text: string, tone: 'info' | 'success' | 'warning' | 'error') => void
}

/** 状态到 chip tone 的映射。 */
function jobTone(status: JobStatus): string {
  if (status === 'failed') return 'danger'
  if (status === 'running' || status === 'stopping') return 'info'
  if (status === 'unknown') return 'warning'
  return 'success'
}

/** 任务耗时（毫秒）：运行中算到当前时间。 */
function jobDurationMs(job: Job, now: number): number {
  return Math.max(0, (job.endedAt ?? now) - job.startedAt)
}

/**
 * 任务页展示组件。
 * @param props - 两个列表、加载/错误状态与动作回调。
 * @returns 页面。
 */
export function TasksPanel(props: TasksPanelProps) {
  const {
    tasks,
    tasksLoading,
    tasksError,
    tasksAvailable,
    jobs,
    jobsLoading,
    jobsError,
    busyKey,
    actionError,
    onRefresh,
    onStartTask,
    onRetryTask,
    onCancelTask,
    onKillJob,
    onReadJobOutput,
    onNotify,
  } = props
  const [tab, setTab] = useState<TasksTab>('tasks')
  const [expandedTask, setExpandedTask] = useState<string | undefined>(undefined)
  const [outputJobId, setOutputJobId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [])

  const counts = useMemo(() => taskCounts(tasks), [tasks])
  const runningJobs = jobs.filter((job) => job.status === 'running' || job.status === 'stopping').length
  const completedJobs = jobs.filter((job) => job.status === 'completed').length
  const failedJobs = jobs.filter((job) => job.status === 'failed' || job.status === 'killed').length
  const outputBytes = jobs.reduce((total, job) => total + (job.outputBytes ?? 0), 0)
  const tasksBusy = busyKey !== undefined && busyKey !== 'refresh'

  return (
    <div className="view-shell">
      <header className="view-head">
        <div className="view-title">
          <span className="view-eyebrow">OPERATIONS</span>
          <h1>任务</h1>
          <span className="view-path">
            持久任务（tasks）记录在 &lt;home&gt;/tasks，跨重启保留；后台进程（jobs）只在当前宿主进程内运行，两者不是同一种对象。
          </span>
        </div>
        <div className="view-actions">
          <button type="button" className="btn btn-sm" disabled={tasksLoading || jobsLoading} onClick={onRefresh}>
            {tasksLoading || jobsLoading
              ? <Loader2 size={12} className="spin" />
              : <RefreshCw size={12} />} 刷新
          </button>
          <button
            type="button"
            className="icon-btn"
            title="导出后台进程 CSV"
            aria-label="导出后台进程 CSV"
            disabled={jobs.length === 0}
            onClick={() => {
              const cell = (value: string | number) => `"${String(value).replace(/"/g, '""')}"`
              const rows = [
                ['id', 'kind', 'label', 'status', 'live', 'exitCode', 'startedAt', 'endedAt', 'outputBytes', 'detail'].join(','),
                ...jobs.map((job) =>
                  [
                    job.id,
                    job.kind,
                    job.label,
                    job.status,
                    job.live ? 'live' : 'history',
                    job.exitCode ?? '',
                    new Date(job.startedAt).toISOString(),
                    job.endedAt === undefined ? '' : new Date(job.endedAt).toISOString(),
                    job.outputBytes ?? 0,
                    job.detail ?? '',
                  ]
                    .map(cell)
                    .join(','),
                ),
              ]
              downloadText('harness-jobs.csv', rows.join('\n'), 'text/csv;charset=utf-8')
              onNotify?.('后台进程数据已导出为 CSV', 'success')
            }}
          >
            <Download size={13} />
          </button>
        </div>
      </header>

      <div className="view-scroll">
        <div className="tasks-inner">
          {actionError !== undefined && (
            <div className="composer-alert" role="alert" data-tone="danger">
              <AlertTriangle size={13} />
              <span>任务操作失败：{actionError}</span>
            </div>
          )}

          <div className="metric-grid four">
            {tab === 'tasks' ? (
              <>
                <MetricCard icon={<RefreshCw size={14} />} label="运行中" value={String(counts.running)} hint="交给 jobs 执行中" tone="info" />
                <MetricCard icon={<Clock3 size={14} />} label="等待启动" value={String(counts.pending)} hint="pending" tone="accent" />
                <MetricCard icon={<AlertTriangle size={14} />} label="失败/中断" value={String(counts.failed)} hint="failed 或 interrupted" tone="danger" />
                <MetricCard icon={<CheckCircle2 size={14} />} label="已完成" value={String(counts.completed)} hint="正常结算" tone="success" />
              </>
            ) : (
              <>
                <MetricCard icon={<RefreshCw size={14} />} label="运行中" value={String(runningJobs)} hint="含停止中" tone="info" />
                <MetricCard icon={<CheckCircle2 size={14} />} label="已完成" value={String(completedJobs)} hint="正常结算" tone="success" />
                <MetricCard icon={<AlertTriangle size={14} />} label="失败/停止" value={String(failedJobs)} hint="failed 或 killed" tone="danger" />
                <MetricCard icon={<Zap size={14} />} label="输出" value={compactNumber(outputBytes)} hint="累计字节（B）" tone="accent" />
              </>
            )}
          </div>

          <div className="tasks-toolbar">
            <div className="view-tabs">
              <button type="button" data-active={tab === 'tasks'} onClick={() => setTab('tasks')} title="持久任务：跨重启保留，有 attempt 历史">
                <ListChecks size={13} /> 持久任务 <span className="tab-count">{tasks.length}</span>
              </button>
              <button type="button" data-active={tab === 'jobs'} onClick={() => setTab('jobs')} title="后台进程：只在宿主进程内运行">
                <TerminalSquare size={13} /> 后台进程 <span className="tab-count">{jobs.length}</span>
              </button>
            </div>
            <div className="tasks-toolbar-right">
              <span className="mono">
                {tab === 'tasks' ? `${counts.running} 正在运行` : `${runningJobs} 正在运行`}
              </span>
            </div>
          </div>

          {tab === 'tasks' ? (
            <TasksSection
              tasks={tasks}
              loading={tasksLoading}
              error={tasksError}
              available={tasksAvailable}
              busyKey={busyKey}
              expandedTask={expandedTask}
              onToggleExpand={(id) => setExpandedTask((current) => (current === id ? undefined : id))}
              onStartTask={onStartTask}
              onRetryTask={onRetryTask}
              onCancelTask={onCancelTask}
              now={now}
            />
          ) : (
            <JobsSection
              jobs={jobs}
              loading={jobsLoading}
              error={jobsError}
              busyKey={busyKey}
              now={now}
              onKillJob={onKillJob}
              onOpenOutput={setOutputJobId}
            />
          )}
          {tasksBusy && <span className="form-hint">正在执行任务操作…</span>}
        </div>
      </div>

      <JobOutputModal jobId={outputJobId} onClose={() => setOutputJobId(null)} onReadJobOutput={onReadJobOutput} onKillJob={onKillJob} />
    </div>
  )
}

/** 持久任务列表区。 */
function TasksSection(props: {
  readonly tasks: readonly TaskViewRow[]
  readonly loading: boolean
  readonly error?: string
  readonly available: boolean
  readonly busyKey?: string
  readonly expandedTask?: string
  readonly onToggleExpand: (id: string) => void
  readonly onStartTask: (id: string) => void
  readonly onRetryTask: (id: string) => void
  readonly onCancelTask: (id: string) => void
  readonly now: number
}) {
  const { tasks, loading, error, available, busyKey, expandedTask, onToggleExpand, onStartTask, onRetryTask, onCancelTask, now } = props
  const busy = busyKey !== undefined && busyKey !== 'refresh'

  if (error !== undefined) {
    return (
      <div className="composer-alert" role="alert" data-tone="danger">
        <AlertTriangle size={13} />
        <span>持久任务读取失败：{error}</span>
      </div>
    )
  }
  if (loading && tasks.length === 0) {
    return <div className="inspector-empty">正在读取持久任务…</div>
  }
  if (!available) {
    return (
      <div className="inspector-empty">
        当前 harness 没有挂载持久任务库（/api/tasks 返回 available=false），这里没有可展示的持久任务。
      </div>
    )
  }
  if (tasks.length === 0) {
    return (
      <div className="inspector-empty">
        当前会话还没有持久任务。模型用 <code className="mono">task_create</code> 创建；这里可以启动、重试或取消。
      </div>
    )
  }

  return (
    <div className="job-list">
      {tasks.map((task) => {
        const actions = taskActions(task.status)
        const expanded = expandedTask === task.id
        return (
          <div className="job-card" key={task.id} data-status={taskCardStatus(task.status)}>
            <div className="job-status">
              {task.status === 'running' ? <span className="job-spinner" />
                : task.status === 'completed' ? <CheckCircle2 size={15} />
                  : task.status === 'pending' ? <Clock3 size={15} />
                    : <X size={15} />}
            </div>
            <div className="job-main">
              <div className="job-title-row">
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-label={expanded ? `收起任务 ${task.title}` : `展开任务 ${task.title}`}
                  aria-expanded={expanded}
                  onClick={() => onToggleExpand(task.id)}
                >
                  {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </button>
                <b>{task.title}</b>
                <span className="chip mono" data-tone={taskStatusTone(task.status)}>{taskStatusLabel(task.status)}</span>
                <span className="job-kind mono">{task.kind}</span>
                <span className="chip mono">attempts {task.attempts}</span>
                {task.jobId !== undefined && <span className="job-agent mono">job {task.jobId}</span>}
                {task.owner === undefined && <span className="chip mono">无主</span>}
              </div>
              <p className="job-detail">{task.error ?? task.result ?? task.instruction}</p>
              {expanded && (
                <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                  <div className="mono" style={{ fontSize: 9, color: 'var(--text-3)' }}>id {task.id}</div>
                  <div>
                    <div className="form-hint">指令</div>
                    <div className="mcp-command" style={{ marginTop: 2 }}>{task.instruction}</div>
                  </div>
                  {task.error !== undefined && (
                    <div>
                      <div className="form-hint">错误</div>
                      <div className="mcp-error" role="alert"><AlertTriangle size={11} /><span>{task.error}</span></div>
                    </div>
                  )}
                  {task.result !== undefined && (
                    <div>
                      <div className="form-hint">结果摘要</div>
                      <div className="mcp-command" style={{ marginTop: 2 }}>{task.result}</div>
                    </div>
                  )}
                  <div>
                    <div className="form-hint"><History size={10} /> attempt 历史</div>
                    {task.history.length === 0
                      ? <div className="form-hint">还没有开始过。</div>
                      : (
                        <div style={{ display: 'grid', gap: 3, marginTop: 3 }}>
                          {task.history.map((attempt) => (
                            <div key={`${task.id}-${attempt.attempt}`} className="mono" style={{ fontSize: 9, color: 'var(--text-3)' }}>
                              #{attempt.attempt} · {attempt.status}
                              {attempt.jobId === undefined ? '' : ` · job ${attempt.jobId}`}
                              {attempt.startedAt === undefined ? '' : ` · 开始 ${new Date(attempt.startedAt).toLocaleString()}`}
                              {attempt.endedAt === undefined ? '' : ` · 结束 ${new Date(attempt.endedAt).toLocaleString()}`}
                              {attempt.error === undefined ? '' : ` · ${attempt.error}`}
                              {attempt.result === undefined ? '' : ` · ${attempt.result}`}
                            </div>
                          ))}
                        </div>
                      )}
                  </div>
                </div>
              )}
            </div>
            <div className="job-meta">
              <span>{relativeTime(task.updatedAt, now)}</span>
              <span className="mono">更新</span>
            </div>
            <div className="job-actions">
              {actions.start && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => onStartTask(task.id)}
                >
                  {busyKey === `start:${task.id}` ? <Loader2 size={11} className="spin" /> : null} 启动
                </button>
              )}
              {actions.retry && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => onRetryTask(task.id)}
                >
                  {busyKey === `retry:${task.id}` ? <Loader2 size={11} className="spin" /> : null} 重试
                </button>
              )}
              {actions.cancel && (
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={busy}
                  onClick={() => onCancelTask(task.id)}
                >
                  {busyKey === `cancel:${task.id}` ? <Loader2 size={11} className="spin" /> : null} 取消
                </button>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** 后台进程列表区。 */
function JobsSection(props: {
  readonly jobs: readonly Job[]
  readonly loading: boolean
  readonly error?: string
  readonly busyKey?: string
  readonly now: number
  readonly onKillJob: (id: string) => void
  readonly onOpenOutput: (id: string) => void
}) {
  const { jobs, loading, error, busyKey, now, onKillJob, onOpenOutput } = props
  if (error !== undefined) {
    return (
      <div className="composer-alert" role="alert" data-tone="danger">
        <AlertTriangle size={13} />
        <span>后台进程读取失败：{error}</span>
      </div>
    )
  }
  if (loading && jobs.length === 0) {
    return <div className="inspector-empty">正在读取后台进程…</div>
  }
  if (jobs.length === 0) {
    return (
      <div className="inspector-empty">
        当前会话还没有后台进程。模型用 <code className="mono">job_start</code> 启动的进程会出现在这里。
      </div>
    )
  }
  return (
    <div className="job-list">
      {jobs.map((job) => (
        <div className="job-card" key={job.id} data-status={job.status}>
          <div className="job-status">
            {job.status === 'running' || job.status === 'stopping' ? (
              <span className="job-spinner" />
            ) : job.status === 'completed' ? (
              <CheckCircle2 size={15} />
            ) : job.status === 'unknown' ? (
              <Clock3 size={15} />
            ) : (
              <X size={15} />
            )}
          </div>
          <div className="job-main">
            <div className="job-title-row">
              <b>{job.label}</b>
              <span className="chip mono" data-tone={jobTone(job.status)}>{statusLabel(job.status)}</span>
              <span className="job-agent mono">{job.id}</span>
              <span className="job-kind mono">{job.kind}</span>
              {job.owner === undefined && <span className="chip mono">无主</span>}
              {!job.live && <span className="chip mono" data-tone="warning">历史</span>}
            </div>
            <p className="job-detail">
              {job.detail ?? (job.live ? '由本进程跟踪，输出环保留在内存里' : '只有会话记录里的生命周期事件，没有输出环')}
            </p>
            {!job.live && job.status === 'unknown' && (
              <p className="job-detail">日志里只有 job/start、没有 job/end：结算没有被记录，不能推断完成或失败，也不会重放。</p>
            )}
          </div>
          <div className="job-meta">
            <span>{relativeTime(job.startedAt, now)}</span>
            <span className="mono">{formatDurationMs(jobDurationMs(job, now))}</span>
            <span className="mono">{compactNumber(job.outputBytes ?? 0)} B</span>
          </div>
          <div className="job-actions">
            <button type="button" className="icon-btn sm" title="查看进程输出" onClick={() => onOpenOutput(job.id)}>
              <TerminalSquare size={12} />
            </button>
            {(job.status === 'running' || job.status === 'stopping') && job.live && (
              <button
                type="button"
                className="icon-btn sm"
                title="停止进程"
                disabled={busyKey === `kill:${job.id}`}
                onClick={() => onKillJob(job.id)}
              >
                <Square size={12} />
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  )
}

/** 后台进程输出弹窗。 */
function JobOutputModal(props: {
  readonly jobId: string | null
  readonly onClose: () => void
  readonly onReadJobOutput: (id: string, offset?: number) => Promise<JobOutput>
  readonly onKillJob: (id: string) => void
}) {
  const { jobId, onClose, onReadJobOutput, onKillJob } = props
  const [output, setOutput] = useState<JobOutput | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (jobId === null) {
      setOutput(null)
      setError(null)
      return
    }
    setLoading(true)
    setError(null)
    void onReadJobOutput(jobId, 0)
      .then((value) => setOutput(value))
      .catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : String(reason))
        setOutput(null)
      })
      .finally(() => setLoading(false))
  }, [jobId, onReadJobOutput])

  return (
    <Modal
      open={jobId !== null}
      onClose={onClose}
      title="后台进程输出"
      description={jobId === null ? '读保留的输出环；历史进程没有输出。' : `${jobId} · 输出只保留在宿主进程内`}
      width={720}
    >
      <div className="task-log">
        {loading && <div className="inspector-empty">正在读取输出…</div>}
        {error !== null && (
          <div className="composer-alert" role="alert" data-tone="danger">
            <AlertTriangle size={13} />
            <span>读取输出失败：{error}</span>
          </div>
        )}
        {output?.unavailable === true && (
          <div className="inspector-empty">
            {output.reason ?? '输出只保留在宿主进程内，历史进程没有可读输出。'}
          </div>
        )}
        {output !== null && output.unavailable !== true && (
          <pre className="mono" style={{ whiteSpace: 'pre-wrap', maxHeight: 420, overflow: 'auto', margin: 0 }}>
            {output.output.length === 0 ? '(没有新输出)' : output.output}
          </pre>
        )}
        {output !== null && output.lostBytes > 0 && (
          <div className="menu-foot" role="note">
            有 {output.lostBytes} 字节已经超出保留上限被淘汰，读不到。
          </div>
        )}
      </div>
      <div className="modal-actions">
        <button
          type="button"
          className="btn"
          disabled={output === null || output.unavailable === true}
          onClick={() => {
            if (output === null) return
            void navigator.clipboard
              .writeText(output.output)
              .catch(() => undefined)
          }}
        >
          复制输出
        </button>
        {jobId !== null && (
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => {
              onKillJob(jobId)
              onClose()
            }}
          >
            <Square size={12} /> 停止进程
          </button>
        )}
        <button type="button" className="btn btn-primary" onClick={onClose}>
          关闭
        </button>
      </div>
    </Modal>
  )
}

/** 指标卡。 */
function MetricCard(props: {
  readonly icon: React.ReactNode
  readonly label: string
  readonly value: string
  readonly hint: string
  readonly tone: 'info' | 'success' | 'danger' | 'accent'
}) {
  return (
    <div className="metric-card" data-tone={props.tone}>
      <div className="metric-top">
        <span className="metric-icon">{props.icon}</span>
        <span>{props.label}</span>
      </div>
      <div className="metric-value mono">{props.value}</div>
      <div className="metric-hint">{props.hint}</div>
    </div>
  )
}
