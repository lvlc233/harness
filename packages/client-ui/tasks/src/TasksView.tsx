import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Download,
  ListChecks,
  RefreshCw,
  Square,
  TerminalSquare,
  X,
  Zap,
} from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { compactNumber, downloadText, formatDurationMs, relativeTime, statusLabel } from '@new-harness/client-ui-core/format'
import type { Job, JobOutput, JobStatus } from '@new-harness/client-ui-core/types'
import { Modal } from '@new-harness/client-ui-kit/Modal'

/** 刷新间隔：后台任务的输出环与状态只在宿主进程里，页面用轮询观察。 */
const REFRESH_MS = 2_000

/** 状态到 chip tone 的映射。 */
function toneOf(status: JobStatus): string {
  if (status === 'failed') return 'danger'
  if (status === 'running' || status === 'stopping') return 'info'
  if (status === 'unknown') return 'warning'
  return 'success'
}

/** 任务耗时（毫秒）：运行中算到当前时间。 */
function durationMsOf(job: Job, now: number): number {
  return Math.max(0, (job.endedAt ?? now) - job.startedAt)
}

export function TasksView() {
  const jobs = useUIStore((state) => state.jobs)
  const jobsError = useUIStore((state) => state.jobsError)
  const jobsLoaded = useUIStore((state) => state.jobsLoaded)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const refreshJobs = useUIStore((state) => state.refreshJobs)
  const killJob = useUIStore((state) => state.killJob)
  const pushToast = useUIStore((state) => state.pushToast)
  const [outputJobId, setOutputJobId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    void refreshJobs()
    const timer = setInterval(() => {
      setNow(Date.now())
      void refreshJobs()
    }, REFRESH_MS)
    return () => clearInterval(timer)
  }, [refreshJobs, activeSessionId])

  const running = jobs.filter((job) => job.status === 'running' || job.status === 'stopping').length
  const completed = jobs.filter((job) => job.status === 'completed').length
  const failed = jobs.filter((job) => job.status === 'failed' || job.status === 'killed').length
  const outputBytes = jobs.reduce((total, job) => total + (job.outputBytes ?? 0), 0)

  return (
    <div className="view-shell">
      <header className="view-head">
        <div className="view-title">
          <span className="view-eyebrow">OPERATIONS</span>
          <h1>任务</h1>
          <span className="view-path">
            当前会话的后台任务：运行中可读输出与停止；结算后的任务保留在会话记录里
          </span>
        </div>
        <div className="view-actions">
          <button type="button" className="btn btn-sm" onClick={() => void refreshJobs()}>
            <RefreshCw size={12} /> 刷新
          </button>
          <button
            type="button"
            className="icon-btn"
            title="导出任务 CSV"
            aria-label="导出任务 CSV"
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
              pushToast('任务数据已导出为 CSV', 'success')
            }}
          >
            <Download size={13} />
          </button>
        </div>
      </header>

      <div className="view-scroll">
        <div className="tasks-inner">
          <div className="metric-grid four">
            <MetricCard icon={<RefreshCw size={14} />} label="运行中" value={String(running)} hint="含停止中" tone="info" />
            <MetricCard icon={<CheckCircle2 size={14} />} label="已完成" value={String(completed)} hint="正常结算" tone="success" />
            <MetricCard icon={<AlertTriangle size={14} />} label="失败/停止" value={String(failed)} hint="failed 或 killed" tone="danger" />
            <MetricCard icon={<Zap size={14} />} label="输出" value={compactNumber(outputBytes)} hint="累计字节（B）" tone="accent" />
          </div>

          {jobsError !== undefined && (
            <div className="composer-alert" role="alert" data-tone="danger">
              <AlertTriangle size={13} />
              <span>任务列表加载失败：{jobsError}</span>
              <button type="button" onClick={() => void refreshJobs()}>重试</button>
            </div>
          )}

          <div className="tasks-toolbar">
            <div className="view-tabs">
              <button type="button" data-active="true" title="当前会话可见的后台任务">
                <ListChecks size={13} /> 任务记录 <span className="tab-count">{jobs.length}</span>
              </button>
            </div>
            <div className="tasks-toolbar-right">
              <span className="mono">{running} 正在运行</span>
            </div>
          </div>

          {!jobsLoaded && jobsError === undefined && (
            <div className="inspector-empty">正在读取任务…</div>
          )}
          {jobsLoaded && jobs.length === 0 && jobsError === undefined && (
            <div className="inspector-empty">
              当前会话还没有后台任务。模型用 <code className="mono">job_start</code> 启动的进程会出现在这里。
            </div>
          )}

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
                    <span className="chip mono" data-tone={toneOf(job.status)}>
                      {statusLabel(job.status)}
                    </span>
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
                  <span className="mono">{formatDurationMs(durationMsOf(job, now))}</span>
                  <span className="mono">{compactNumber(job.outputBytes ?? 0)} B</span>
                </div>
                <div className="job-actions">
                  <button
                    type="button"
                    className="icon-btn sm"
                    title="查看任务输出"
                    onClick={() => setOutputJobId(job.id)}
                  >
                    <TerminalSquare size={12} />
                  </button>
                  {(job.status === 'running' || job.status === 'stopping') && job.live && (
                    <button
                      type="button"
                      className="icon-btn sm"
                      title="停止任务"
                      onClick={() => void killJob(job.id)}
                    >
                      <Square size={12} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      <JobOutputModal
        jobId={outputJobId}
        onClose={() => setOutputJobId(null)}
      />
    </div>
  )
}

function JobOutputModal({
  jobId,
  onClose,
}: {
  jobId: string | null
  onClose: () => void
}) {
  const jobs = useUIStore((state) => state.jobs)
  const readJobOutput = useUIStore((state) => state.readJobOutput)
  const killJob = useUIStore((state) => state.killJob)
  const pushToast = useUIStore((state) => state.pushToast)
  const [output, setOutput] = useState<JobOutput | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const job = jobId === null ? undefined : jobs.find((entry) => entry.id === jobId)

  useEffect(() => {
    if (jobId === null) {
      setOutput(null)
      setError(null)
      return
    }
    setLoading(true)
    setError(null)
    void readJobOutput(jobId, 0)
      .then((value) => setOutput(value))
      .catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : String(reason))
        setOutput(null)
      })
      .finally(() => setLoading(false))
  }, [jobId, readJobOutput])

  return (
    <Modal
      open={jobId !== null}
      onClose={onClose}
      title={job?.label ?? '任务输出'}
      description={
        job === undefined
          ? '读保留的输出环；历史任务没有输出。'
          : `${job.id} · ${statusLabel(job.status)}${job.live ? ' · 实时输出环' : ' · 历史任务'}`
      }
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
            {output.reason ?? '输出只保留在宿主进程内，历史任务没有可读输出。'}
          </div>
        )}
        {output !== null && output.unavailable !== true && (
          <pre
            className="mono"
            style={{ whiteSpace: 'pre-wrap', maxHeight: 420, overflow: 'auto', margin: 0 }}
          >
            {output.output.length === 0 ? '(没有新输出)' : output.output}
          </pre>
        )}
        {output !== null && output.lostBytes > 0 && (
          <div className="menu-foot" role="note">
            有 {output.lostBytes} 字节已经超出保留上限被淘汰，读不到。
          </div>
        )}
        {job !== undefined && job.detail !== undefined && (
          <div className="menu-foot" role="note">{job.detail}</div>
        )}
      </div>
      <div className="modal-actions">
        <button
          type="button"
          className="btn"
          disabled={job === undefined || output === null || output.unavailable === true}
          onClick={() => {
            if (output === null) return
            navigator.clipboard
              .writeText(output.output)
              .then(() => pushToast('输出已复制', 'success'))
              .catch(() => pushToast('无法访问剪贴板', 'warning'))
          }}
        >
          复制输出
        </button>
        {job !== undefined && job.live && (job.status === 'running' || job.status === 'stopping') && (
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => {
              void killJob(job.id)
              onClose()
            }}
          >
            <Square size={12} /> 停止任务
          </button>
        )}
        <button type="button" className="btn btn-primary" onClick={onClose}>
          关闭
        </button>
      </div>
    </Modal>
  )
}

function MetricCard({
  icon,
  label,
  value,
  hint,
  tone,
}: {
  icon: React.ReactNode
  label: string
  value: string
  hint: string
  tone: 'info' | 'success' | 'danger' | 'accent'
}) {
  return (
    <div className="metric-card" data-tone={tone}>
      <div className="metric-top">
        <span className="metric-icon">{icon}</span>
        <span>{label}</span>
      </div>
      <div className="metric-value mono">{value}</div>
      <div className="metric-hint">{hint}</div>
    </div>
  )
}
