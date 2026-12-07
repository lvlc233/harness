import { useCallback, useState } from 'react'
import {
  cancelTask,
  killHarnessJob,
  listHarnessJobs,
  listTasks,
  readHarnessJobOutput,
  retryTask,
  startTask,
  type HarnessJob,
  type HarnessJobOutput,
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
  readonly error?: string
}

/**
 * 任务表面：持久任务库（`/api/tasks`）与后台作业（`/api/jobs`）两段。
 *
 * 两个列表各自容错、每 2 秒轮询一次；动作失败只在该行就地显示服务端原文。
 * 作业输出按绝对字节偏移读，历史作业读不到时显示原因，不伪造输出。
 */
export function TasksSurface() {
  const [tasks, setTasks] = useState<TasksPayload>()
  const [tasksError, setTasksError] = useState<string>()
  const [tasksLoading, setTasksLoading] = useState(true)
  const [jobs, setJobs] = useState<readonly HarnessJob[]>()
  const [jobsError, setJobsError] = useState<string>()
  const [jobsLoading, setJobsLoading] = useState(true)
  const [busy, setBusy] = useState<string>()
  const [rowError, setRowError] = useState<Record<string, string | undefined>>({})
  const [outputs, setOutputs] = useState<Record<string, OutputView | undefined>>({})
  const [openJobs, setOpenJobs] = useState<ReadonlySet<string>>(() => new Set())

  const loadTasks = useCallback(async (): Promise<void> => {
    try {
      const payload = await listTasks()
      setTasks(payload)
      setTasksError(undefined)
    } catch (error) {
      setTasksError(errorText(error))
    } finally {
      setTasksLoading(false)
    }
  }, [])

  const loadJobs = useCallback(async (): Promise<void> => {
    try {
      const rows = await listHarnessJobs()
      setJobs(rows)
      setJobsError(undefined)
    } catch (error) {
      setJobsError(errorText(error))
    } finally {
      setJobsLoading(false)
    }
  }, [])

  const refresh = useCallback(async (): Promise<void> => {
    await Promise.all([loadTasks(), loadJobs()])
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
      const next = action === 'start' ? await startTask(task.id) : action === 'retry' ? await retryTask(task.id) : await cancelTask(task.id)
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
      const result = await killHarnessJob(undefined, job.id)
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

  const loadOutput = async (jobId: string, offset: number): Promise<void> => {
    setOutputs((previous) => {
      const current = previous[jobId]
      return {
        ...previous,
        [jobId]: {
          text: current?.text ?? '',
          nextOffset: current?.nextOffset ?? 0,
          outputBytes: current?.outputBytes ?? 0,
          lostBytes: current?.lostBytes ?? 0,
          ...(current?.unavailable === true ? { unavailable: true } : {}),
          ...(current?.reason === undefined ? {} : { reason: current.reason }),
          loading: true,
        },
      }
    })
    try {
      const payload: HarnessJobOutput = await readHarnessJobOutput(undefined, jobId, offset)
      setOutputs((previous) => {
        const current = previous[jobId]
        const base = offset === 0 ? '' : (current?.text ?? '')
        return {
          ...previous,
          [jobId]: {
            text: base + payload.output,
            nextOffset: payload.nextOffset,
            outputBytes: payload.outputBytes,
            lostBytes: payload.lostBytes,
            ...(payload.unavailable === true ? { unavailable: true } : {}),
            ...(payload.reason === undefined ? {} : { reason: payload.reason }),
            loading: false,
          },
        }
      })
    } catch (error) {
      setOutputs((previous) => ({
        ...previous,
        [jobId]: {
          text: previous[jobId]?.text ?? '',
          nextOffset: previous[jobId]?.nextOffset ?? 0,
          outputBytes: previous[jobId]?.outputBytes ?? 0,
          lostBytes: previous[jobId]?.lostBytes ?? 0,
          loading: false,
          error: errorText(error),
        },
      }))
    }
  }

  const toggleOutput = (jobId: string): void => {
    setOpenJobs((previous) => {
      const next = new Set(previous)
      if (next.has(jobId)) next.delete(jobId)
      else next.add(jobId)
      return next
    })
    if (openJobs.has(jobId)) return
    if (outputs[jobId] === undefined) void loadOutput(jobId, 0)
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

  const jobOutput = (job: HarnessJob) => {
    const output = outputs[job.id]
    if (output === undefined) return null
    return (
      <div className="sf-output">
        {output.unavailable === true ? (
          <p className="sf-note" data-tone="warning">
            {output.reason ?? '这个作业没有可读的输出环（历史作业）。'}
          </p>
        ) : null}
        {output.error === undefined ? null : <Failure message={output.error} onRetry={() => void loadOutput(job.id, 0)} />}
        {output.lostBytes > 0 ? (
          <p className="sf-note" data-tone="warning">输出环已经淘汰了 {formatBytes(output.lostBytes)} 旧输出。</p>
        ) : null}
        {output.text === '' && output.error === undefined && output.unavailable !== true ? (
          <p className="sf-meta-text">还没有输出。</p>
        ) : (
          <pre className="sf-pre sf-pre-output">{output.text}</pre>
        )}
        <div className="sf-output-foot">
          <span className="sf-meta-text">
            读到 {formatBytes(output.nextOffset)} / 共 {formatBytes(output.outputBytes)}
          </span>
          {output.loading ? <span className="sf-spinner" aria-hidden="true" /> : null}
          {output.nextOffset < output.outputBytes ? (
            <Action icon="download" label="读取新输出" onClick={() => void loadOutput(job.id, output.nextOffset)} />
          ) : null}
        </div>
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
        {open ? jobOutput(job) : null}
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

      <p className="sf-footnote">列表每 2 秒轮询一次；离开这个表面后停止。</p>
    </div>
  )
}
