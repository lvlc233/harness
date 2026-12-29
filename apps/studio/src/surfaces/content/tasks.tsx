import { useCallback, useEffect, useRef, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import {
  cancelTask,
  killHarnessJob,
  listHarnessJobs,
  listTasks,
  readHarnessJobOutput,
  retryTask,
  startTask,
  type HarnessJob,
  type TaskRow,
  type TasksPayload,
} from '@new-harness/client-ui-core/harness-runtime'
import { formatDurationMs, relativeTime } from '@new-harness/client-ui-core/format'
import { Icon } from '../../ui/icons'
import { Action, Chip, Empty, Failure, Loading, Section, errorText, formatBytes, usePoll } from './shared'

/** 任务状态的中文标签；服务端只报这六种。 */
const TASK_LABEL: Record<TaskRow['status'], string> = {
  pending: '待开始',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消',
}

/** 任务状态到标签色调。 */
const TASK_TONE: Record<TaskRow['status'], 'neutral' | 'accent' | 'success' | 'warning' | 'danger'> = {
  pending: 'neutral',
  running: 'accent',
  completed: 'success',
  failed: 'danger',
  interrupted: 'warning',
  cancelled: 'neutral',
}

/** 作业状态到标签色调。 */
const JOB_TONE: Record<HarnessJob['status'], 'neutral' | 'accent' | 'success' | 'warning' | 'danger'> = {
  running: 'accent',
  stopping: 'warning',
  completed: 'success',
  killed: 'neutral',
  failed: 'danger',
  unknown: 'neutral',
}

/** 作业状态的中文标签；`unknown` 表示日志里只有开始、没有结束。 */
const JOB_LABEL: Record<HarnessJob['status'], string> = {
  running: '运行中',
  stopping: '停止中',
  completed: '已完成',
  killed: '已停止',
  failed: '失败',
  unknown: '状态未知',
}

/** 一次作业输出的已读片段。 */
interface OutputView {
  readonly text: string
  readonly nextOffset: number
  readonly outputBytes: number
  readonly lostBytes: number
  readonly unavailable?: boolean
  readonly reason?: string
  readonly loading: boolean
  readonly status?: HarnessJob['status']
  readonly error?: string
}

/**
 * 展开的日志独立读取自己的绝对字节游标；上一请求完成后再读下一次。
 * 收起/换会话会取消未决请求，但在本会话中重新展开仍从已读位置继续。
 */
function JobOutput({ sessionId, jobId, open }: { sessionId?: string; jobId: string; open: boolean }) {
  const [output, setOutput] = useState<OutputView>()
  const [retry, setRetry] = useState(0)
  const [follow, setFollow] = useState(true)
  const cursor = useRef(0)
  const log = useRef<HTMLPreElement>(null)

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    let timer: number | undefined
    const read = async () => {
      const offset = cursor.current
      setOutput((previous) => ({ text: '', nextOffset: offset, outputBytes: 0, lostBytes: 0, ...previous,
        loading: true, error: undefined }))
      try {
        const payload = await readHarnessJobOutput(sessionId, jobId, offset, controller.signal)
        if (controller.signal.aborted) return
        if (payload.id !== jobId || (payload.unavailable !== true &&
            (payload.from < offset || payload.nextOffset < payload.from || payload.nextOffset > payload.outputBytes))) {
          throw new Error('宿主返回了不匹配的作业输出或偏移。')
        }
        const nextOffset = payload.unavailable === true ? offset : payload.nextOffset
        cursor.current = nextOffset
        setOutput((previous) => ({
          text: (previous?.text ?? '') + payload.output,
          nextOffset,
          outputBytes: payload.outputBytes,
          lostBytes: (previous?.lostBytes ?? 0) + payload.lostBytes,
          loading: false,
          status: payload.status,
          ...(payload.unavailable === true ? { unavailable: true } : {}),
          ...(payload.reason === undefined ? {} : { reason: payload.reason }),
        }))
        // 这次输出读取自身给出结算状态与最终字节位置，不用可能过期的作业列表猜。
        if (payload.unavailable !== true && (payload.status === 'running' || payload.status === 'stopping')) {
          timer = window.setTimeout(() => void read(), 2000)
        }
      } catch (error) {
        if (controller.signal.aborted) return
        setOutput((previous) => ({
          text: '', nextOffset: offset, outputBytes: 0, lostBytes: 0, ...previous,
          loading: false, error: errorText(error),
        }))
      }
    }
    void read()
    return () => {
      controller.abort()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [sessionId, jobId, open, retry])

  useEffect(() => {
    if (open && follow && log.current !== null) log.current.scrollTop = log.current.scrollHeight
  }, [open, follow, output?.text])

  if (!open) return null
  if (output === undefined) return <Loading rows={1} label="正在读取作业输出" />
  return <div className="sf-output">
    {output.unavailable === true ? (
      <p className="sf-note" data-tone="warning">{output.reason ?? '这个作业没有可读的输出环（历史作业）。'}</p>
    ) : null}
    {output.error === undefined ? null : <Failure message={output.error} onRetry={() => setRetry((value) => value + 1)} />}
    {output.lostBytes > 0 ? (
      <p className="sf-note" data-tone="warning">输出环已经淘汰了 {formatBytes(output.lostBytes)} 未读字节；日志存在缺口。</p>
    ) : null}
    {output.text === '' ? (output.error === undefined && output.unavailable !== true
      ? <p className="sf-meta-text">{output.loading ? '正在读取输出…' : '还没有输出。'}</p> : null) : (
      <pre ref={log} className="sf-pre sf-pre-output" onScroll={(event) => {
        const target = event.currentTarget
        setFollow(target.scrollHeight - target.scrollTop - target.clientHeight < 8)
      }}>{output.text}</pre>
    )}
    <div className="sf-output-foot">
      <span className="sf-meta-text">{output.unavailable === true
        ? `此前已读 ${formatBytes(output.nextOffset)}`
        : `读到 ${formatBytes(output.nextOffset)} / 共 ${formatBytes(output.outputBytes)}`}</span>
      {output.loading ? <span className="sf-spinner" aria-hidden="true" /> : null}
      {output.error === undefined && output.unavailable !== true && (output.status === 'running' || output.status === 'stopping')
        ? <span className="sf-meta-text">自动更新</span> : null}
      {output.text === '' ? null : <Action onClick={() => setFollow((value) => !value)}>{follow ? '暂停跟随末尾' : '跟随末尾'}</Action>}
    </div>
  </div>
}

/**
 * 任务表面：持久任务库（`/api/tasks`）与后台作业（`/api/jobs`）两段。
 *
 * 两个列表各自容错、每 2 秒轮询一次；动作失败只在该行就地显示服务端原文。
 * 作业输出按绝对字节偏移读，历史作业读不到时显示原因，不伪造输出。
 */
export function TasksSurface() {
  const selected = useUIStore((state) => state.activeSessionId)
  return <SessionTasks key={selected} sessionId={selected === '' ? undefined : selected} />
}

function SessionTasks({ sessionId }: { sessionId?: string }) {
  const [tasks, setTasks] = useState<TasksPayload>()
  const [tasksError, setTasksError] = useState<string>()
  const [tasksLoading, setTasksLoading] = useState(true)
  const [jobs, setJobs] = useState<readonly HarnessJob[]>()
  const [jobsError, setJobsError] = useState<string>()
  const [jobsLoading, setJobsLoading] = useState(true)
  const [busy, setBusy] = useState<string>()
  const [rowError, setRowError] = useState<Record<string, string | undefined>>({})
  const [openJobs, setOpenJobs] = useState<ReadonlySet<string>>(() => new Set())

  const loadTasks = useCallback(async (): Promise<void> => {
    try {
      const payload = await listTasks(undefined, sessionId)
      setTasks(payload)
      setTasksError(undefined)
    } catch (error) {
      setTasksError(errorText(error))
    } finally {
      setTasksLoading(false)
    }
  }, [sessionId])

  const loadJobs = useCallback(async (): Promise<void> => {
    try {
      const rows = await listHarnessJobs(sessionId)
      setJobs(rows)
      setJobsError(undefined)
    } catch (error) {
      setJobsError(errorText(error))
    } finally {
      setJobsLoading(false)
    }
  }, [sessionId])

  const refresh = useCallback(async (): Promise<void> => {
    await loadJobs()
    await loadTasks()
  }, [loadTasks, loadJobs])

  usePoll(refresh, 2000)

  const setError = (key: string, message: string | undefined): void => {
    setRowError((previous) => ({ ...previous, [key]: message }))
  }

  const runTaskAction = async (task: TaskRow, action: 'start' | 'retry' | 'cancel'): Promise<void> => {
    const key = `task:${task.id}`
    setBusy(`${key}:${action}`)
    setError(key, undefined)
    try {
      const next = action === 'start' ? await startTask(task.id, sessionId) : action === 'retry' ? await retryTask(task.id, sessionId) : await cancelTask(task.id, sessionId)
      setTasks((previous) => previous === undefined
        ? previous
        : { ...previous, tasks: previous.tasks.map((row) => row.id === next.id ? next : row) })
      void loadJobs()
    } catch (error) {
      setError(key, errorText(error))
    } finally {
      setBusy(undefined)
    }
  }

  const runJobKill = async (job: HarnessJob): Promise<void> => {
    const key = `job:${job.id}`
    setBusy(key)
    setError(key, undefined)
    try {
      const result = await killHarnessJob(sessionId, job.id)
      setJobs((previous) => previous?.map((row) => row.id === result.job.id ? result.job : row))
      if (result.outcome === 'already-finished') {
        setError(key, '任务已经结束，宿主没有发出停止请求。')
      }
      void loadTasks()
    } catch (error) {
      setError(key, errorText(error))
    } finally {
      setBusy(undefined)
    }
  }

  const toggleOutput = (jobId: string): void => {
    setOpenJobs((previous) => {
      const next = new Set(previous)
      if (next.has(jobId)) next.delete(jobId)
      else next.add(jobId)
      return next
    })
  }

  const taskRow = (task: TaskRow) => {
    const key = `task:${task.id}`
    const busyKey = busy?.startsWith(key) === true ? busy : undefined
    const error = rowError[key]
    return (
      <div className="sf-row sf-row-block" key={task.id}>
        <div className="sf-row-head">
          <span className="sf-row-body">
            <span className="sf-row-title">{task.title}</span>
            <span className="sf-row-meta">
              <Chip tone={TASK_TONE[task.status]}>{TASK_LABEL[task.status]}</Chip>
              <Chip>{task.kind}</Chip>
              <span className="sf-meta-text">第 {task.attempts} 次尝试</span>
              <span className="sf-meta-text">更新于 {relativeTime(task.updatedAt)}</span>
              {task.jobId === undefined ? null : <span className="sf-meta-text sf-mono">job {task.jobId}</span>}
            </span>
          </span>
          <div className="sf-row-actions">
            {task.status === 'pending' ? (
              <Action icon="play" label={`开始 ${task.title}`} busy={busyKey === `${key}:start`} onClick={() => void runTaskAction(task, 'start')} />
            ) : null}
            {task.status === 'failed' || task.status === 'interrupted' || task.status === 'cancelled' || task.status === 'completed' ? (
              <Action icon="refresh" label={`重试 ${task.title}`} busy={busyKey === `${key}:retry`} onClick={() => void runTaskAction(task, 'retry')} />
            ) : null}
            {task.status === 'pending' || task.status === 'running' ? (
              <Action icon="stop" label={`取消 ${task.title}`} busy={busyKey === `${key}:cancel`} onClick={() => void runTaskAction(task, 'cancel')} />
            ) : null}
          </div>
        </div>
        <details className="sf-details">
          <summary>指令与尝试记录</summary>
          <pre className="sf-pre">{task.instruction}</pre>
          {task.error === undefined ? null : <p className="sf-row-error">错误：{task.error}</p>}
          {task.result === undefined ? null : <p className="sf-row-note">结果：{task.result}</p>}
          {task.history.length === 0 ? (
            <p className="sf-meta-text">还没有尝试记录。</p>
          ) : (
            <ol className="sf-attempts">
              {task.history.map((attempt) => (
                <li key={`${task.id}:${attempt.attempt}`}>
                  <span className="sf-mono">#{attempt.attempt}</span>
                  <Chip>{attempt.status}</Chip>
                  {attempt.startedAt === undefined ? null : <span className="sf-meta-text">开始 {relativeTime(attempt.startedAt)}</span>}
                  {attempt.endedAt === undefined ? null : <span className="sf-meta-text">结束 {relativeTime(attempt.endedAt)}</span>}
                  {attempt.jobId === undefined ? null : <span className="sf-meta-text sf-mono">{attempt.jobId}</span>}
                  {attempt.error === undefined ? null : <span className="sf-row-error">{attempt.error}</span>}
                  {attempt.result === undefined ? null : <span className="sf-meta-text">{attempt.result}</span>}
                </li>
              ))}
            </ol>
          )}
        </details>
        {error === undefined ? null : <p className="sf-row-error" role="alert">{error}</p>}
      </div>
    )
  }

  const jobRow = (job: HarnessJob) => {
    const key = `job:${job.id}`
    const error = rowError[key]
    const open = openJobs.has(job.id)
    const elapsed = job.endedAt === undefined
      ? `已运行 ${formatDurationMs(Math.max(0, Date.now() - job.startedAt))}`
      : formatDurationMs(job.endedAt - job.startedAt)
    return (
      <div className="sf-row sf-row-block" key={job.id}>
        <div className="sf-row-head">
          <span className="sf-row-body">
            <span className="sf-row-title">{job.label}</span>
            <span className="sf-row-meta">
              <Chip tone={JOB_TONE[job.status]}>
                {job.status === 'running' ? <span className="sf-dot" data-tone="accent" data-pulse="true" /> : null}
                {JOB_LABEL[job.status]}
              </Chip>
              <Chip>{job.kind}</Chip>
              <span className="sf-meta-text">{elapsed}</span>
              <span className="sf-meta-text">始于 {relativeTime(job.startedAt)}</span>
              {job.exitCode === undefined || job.exitCode === null ? null : <span className="sf-meta-text">退出码 {job.exitCode}</span>}
              {job.outputBytes === undefined ? null : <span className="sf-meta-text">{formatBytes(job.outputBytes)} 输出</span>}
              {job.owner === undefined ? null : <span className="sf-meta-text sf-mono">owner {job.owner}</span>}
            </span>
            {job.detail === undefined ? null : <span className="sf-row-note">{job.detail}</span>}
          </span>
          <div className="sf-row-actions">
            <Action icon={open ? 'chevron-down' : 'terminal'} label={open ? '收起输出' : '查看输出'} onClick={() => toggleOutput(job.id)} />
            {job.live ? (
              <Action
                icon="stop"
                tone="danger"
                label={`停止 ${job.label}`}
                busy={busy === key}
                onClick={() => void runJobKill(job)}
              />
            ) : null}
          </div>
        </div>
        <JobOutput sessionId={sessionId} jobId={job.id} open={open} />
        {error === undefined ? null : <p className="sf-row-error" role="alert">{error}</p>}
      </div>
    )
  }

  return (
    <div className="sf-root">
      <Section
        title="持久任务"
        hint={tasks?.available === false ? '未挂载' : tasks === undefined ? undefined : `${tasks.tasks.length} 个`}
        actions={<Action icon="refresh" label="刷新任务" onClick={() => void refresh()} />}
      >
        {tasksError === undefined ? null : <Failure message={tasksError} onRetry={() => void refresh()} />}
        {tasksLoading && tasks === undefined ? (
          <Loading rows={2} />
        ) : tasks === undefined ? null : tasks.available === false ? (
          <Empty
            icon="tasks"
            title="这个 harness 没有挂载持久任务库"
            detail="宿主报告 available=false：任务不能创建，也不会出现在这里。后台作业不受影响。"
          />
        ) : tasks.tasks.length === 0 ? (
          <Empty icon="tasks" title="还没有持久任务" detail="任务由对话里的工具创建；这里列出当前会话可见的任务。" />
        ) : (
          <div className="sf-card">{tasks.tasks.map(taskRow)}</div>
        )}
      </Section>

      <Section
        title="后台作业"
        hint={jobs === undefined ? undefined : `${jobs.length} 个`}
        actions={<Action icon="refresh" label="刷新作业" onClick={() => void loadJobs()} />}
      >
        {jobsError === undefined ? null : <Failure message={jobsError} onRetry={() => void loadJobs()} />}
        {jobsLoading && jobs === undefined ? (
          <Loading rows={2} />
        ) : jobs === undefined ? null : jobs.length === 0 ? (
          <Empty
            icon="terminal"
            title="当前会话没有后台作业"
            detail="作业由 shell / subagent 等工具产生；结束的作业仍会列在这里，输出读不到时会写明原因。"
          />
        ) : (
          <div className="sf-card">{jobs.map(jobRow)}</div>
        )}
      </Section>

      <p className="sf-footnote">列表和已展开的运行中日志每 2 秒更新；收起日志或结束作业后停止读取。</p>
    </div>
  )
}
