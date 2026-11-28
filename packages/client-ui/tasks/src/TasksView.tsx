import { useState } from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CalendarClock,
  CheckCircle2,
  Clock3,
  Download,
  ListChecks,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Square,
  Timer,
  Workflow,
  X,
  Zap,
} from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { compactNumber, downloadText, formatDuration, relativeTime, statusLabel } from '@new-harness/client-ui-core/format'
import { Modal } from '@new-harness/client-ui-kit/Modal'

type TaskTab = 'jobs' | 'agents' | 'automations'

export function TasksView() {
  const jobs = useUIStore((state) => state.jobs)
  const subAgents = useUIStore((state) => state.subAgents)
  const automations = useUIStore((state) => state.automations)
  const cancelJob = useUIStore((state) => state.cancelJob)
  const toggleAutomation = useUIStore((state) => state.toggleAutomation)
  const setActiveSession = useUIStore((state) => state.setActiveSession)
  const setView = useUIStore((state) => state.setView)
  const pushToast = useUIStore((state) => state.pushToast)
  const addJob = useUIStore((state) => state.addJob)
  const [tab, setTab] = useState<TaskTab>('jobs')
  const [newTaskOpen, setNewTaskOpen] = useState(false)
  const [taskTitle, setTaskTitle] = useState('')
  const [taskAgent, setTaskAgent] = useState('harness')
  const [taskDetail, setTaskDetail] = useState('')
  const [logsOpen, setLogsOpen] = useState(false)
  const [logJobId, setLogJobId] = useState<string | null>(null)

  const running = jobs.filter((job) => job.status === 'running').length
  const done = jobs.filter((job) => job.status === 'done').length
  const failed = jobs.filter((job) => job.status === 'failed').length
  const jobTokens = jobs.reduce((total, job) => total + job.tokens, 0)

  return (
    <div className="view-shell">
      <header className="view-head">
        <div className="view-title">
          <span className="view-eyebrow">OPERATIONS</span>
          <h1>任务</h1>
          <span className="view-path">后台作业、子智能体与自动化</span>
        </div>
        <div className="view-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setLogJobId(null)
              setLogsOpen(true)
            }}
          >
            <Activity size={12} /> 运行日志
          </button>
          <button
            type="button"
            className="icon-btn"
            title="导出任务 CSV"
            aria-label="导出任务 CSV"
            onClick={() => {
              const cell = (value: string | number) => `"${String(value).replace(/"/g, '""')}"`
              const rows = [
                ['id', 'title', 'status', 'agent', 'kind', 'started', 'durationSec', 'tokens', 'progress', 'detail'].join(','),
                ...jobs.map((job) =>
                  [
                    job.id,
                    job.title,
                    job.status,
                    job.agent,
                    job.kind,
                    job.startedLabel,
                    job.durationSec,
                    job.tokens,
                    job.progress,
                    job.detail,
                  ]
                    .map(cell)
                    .join(','),
                ),
              ]
              downloadText('harness-tasks.csv', rows.join('\n'), 'text/csv;charset=utf-8')
              pushToast('任务数据已导出为 CSV', 'success')
            }}
          >
            <Download size={13} />
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setNewTaskOpen(true)}>
            <Plus size={12} /> 新建任务
          </button>
        </div>
      </header>

      <div className="view-scroll">
        <div className="tasks-inner">
          <div className="metric-grid four">
            <MetricCard icon={<RefreshCw size={14} />} label="运行中" value={String(running)} hint="后台作业与子智能体" tone="info" />
            <MetricCard icon={<CheckCircle2 size={14} />} label="今日完成" value={String(done)} hint="含自动化任务" tone="success" />
            <MetricCard icon={<AlertTriangle size={14} />} label="失败" value={String(failed)} hint="1 个需要重试" tone="danger" />
            <MetricCard icon={<Zap size={14} />} label="任务用量" value={compactNumber(jobTokens)} hint="本轮消耗的 tokens" tone="accent" />
          </div>

          <div className="tasks-toolbar">
            <div className="view-tabs">
              <button
                type="button"
                data-active={tab === 'jobs'}
                onClick={() => setTab('jobs')}
                title="任务记录：后台作业、子智能体与自动化的混合列表；右侧标签是独立管理页"
              >
                <ListChecks size={13} /> 任务记录 <span className="tab-count">{jobs.length}</span>
              </button>
              <button type="button" data-active={tab === 'agents'} onClick={() => setTab('agents')}>
                <Bot size={13} /> 子智能体 <span className="tab-count">{subAgents.length}</span>
              </button>
              <button type="button" data-active={tab === 'automations'} onClick={() => setTab('automations')}>
                <Workflow size={13} /> 自动化 <span className="tab-count">{automations.length}</span>
              </button>
            </div>
            <div className="tasks-toolbar-right">
              <span className="mono">{running} 正在运行</span>
              <button type="button" className="icon-btn sm" onClick={() => pushToast('任务列表已刷新', 'info')}>
                <RefreshCw size={12} />
              </button>
            </div>
          </div>

          {tab === 'jobs' && (
            <div className="job-list">
              {jobs.map((job) => (
                <div className="job-card" key={job.id} data-status={job.status}>
                  <div className="job-status">
                    {job.status === 'running' ? (
                      <span className="job-spinner" />
                    ) : job.status === 'done' ? (
                      <CheckCircle2 size={15} />
                    ) : job.status === 'failed' ? (
                      <X size={15} />
                    ) : (
                      <Clock3 size={15} />
                    )}
                  </div>
                  <div className="job-main">
                    <div className="job-title-row">
                      <b>{job.title}</b>
                      <span
                        className="chip mono"
                        data-tone={
                          job.status === 'failed'
                            ? 'danger'
                            : job.status === 'running'
                              ? 'info'
                              : job.status === 'queued'
                                ? 'warning'
                                : 'success'
                        }
                      >
                        {statusLabel(job.status)}
                      </span>
                      <span className="job-agent mono">@{job.agent}</span>
                      <span className="job-kind mono">{job.kind}</span>
                    </div>
                    <p className="job-detail">{job.detail}</p>
                    {job.status === 'running' && (
                      <div className="job-progress">
                        <div className="progress-track">
                          <i style={{ width: `${job.progress}%` }} />
                        </div>
                        <span className="mono">{job.progress}%</span>
                      </div>
                    )}
                  </div>
                  <div className="job-meta">
                    <span>{job.startedLabel}</span>
                    <span className="mono">{formatDuration(job.durationSec)}</span>
                    <span className="mono">{compactNumber(job.tokens)} tok</span>
                  </div>
                  <div className="job-actions">
                    {job.status === 'running' && (
                      <button type="button" className="icon-btn sm" onClick={() => cancelJob(job.id)} title="取消任务">
                        <Square size={10} />
                      </button>
                    )}
                    {job.sessionId && (
                      <button
                        type="button"
                        className="icon-btn sm"
                        title="打开所属会话"
                        onClick={() => {
                          setActiveSession(job.sessionId!)
                          setView('chat')
                        }}
                      >
                        <ArrowUpRight size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-btn sm"
                      title="查看任务日志"
                      onClick={() => {
                        setLogJobId(job.id)
                        setLogsOpen(true)
                      }}
                    >
                      <MoreHorizontal size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {tab === 'agents' && (
            <div className="agent-grid">
              {subAgents.map((agent) => (
                <div className="agent-card" key={agent.id} data-status={agent.status}>
                  <div className="agent-head">
                    <span className="agent-avatar">{agent.name.slice(0, 2).toUpperCase()}</span>
                    <div className="agent-title">
                      <b>{agent.name}</b>
                      <span>{agent.role}</span>
                    </div>
                    <span className="agent-status" data-status={agent.status}>
                      <span className="dot" />
                      {statusLabel(agent.status)}
                    </span>
                  </div>
                  <p className="agent-task">{agent.task}</p>
                  <div className="agent-progress">
                    <div className="progress-track">
                      <i style={{ width: `${agent.progress}%` }} />
                    </div>
                    <span className="mono">{agent.progress}%</span>
                  </div>
                  <div className="agent-step mono">{agent.step}</div>
                  <div className="agent-foot">
                    <span className="mono">{agent.model.replace('deepseek-', 'DS ')}</span>
                    <span className="mono">{compactNumber(agent.tokens)} tok</span>
                    {agent.parentId && (
                      <button
                        type="button"
                        onClick={() => {
                          setActiveSession(agent.parentId!)
                          setView('chat')
                        }}
                      >
                        打开父会话 <ArrowUpRight size={10} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
              <button type="button" className="agent-add" onClick={() => pushToast('子智能体由主运行自动派生', 'info')}>
                <Plus size={16} />
                <span>派生新的子智能体</span>
                <em>在会话中描述任务，Harness 会按需拆分</em>
              </button>
            </div>
          )}

          {tab === 'automations' && (
            <div className="automation-list">
              {automations.map((automation) => (
                <div className="automation-card" key={automation.id} data-enabled={automation.enabled}>
                  <div className="automation-icon" data-tone={automation.tone}>
                    <CalendarClock size={15} />
                  </div>
                  <div className="automation-main">
                    <div className="automation-title">
                      <b>{automation.name}</b>
                      <span className="chip mono">{automation.schedule}</span>
                      {!automation.enabled && <span className="chip">已暂停</span>}
                    </div>
                    <p>{automation.description}</p>
                    <div className="automation-meta">
                      <span><Clock3 size={10} /> 上次 {automation.lastRun}</span>
                      <span><Timer size={10} /> 下次 {automation.nextRun}</span>
                      <span className="mono">{automation.runs} 次运行</span>
                    </div>
                  </div>
                  <div className="automation-actions">
                    <button type="button" className="btn btn-sm" onClick={() => pushToast(`已触发「${automation.name}」`, 'success')}>
                      <Play size={11} /> 立即运行
                    </button>
                    <button
                      type="button"
                      className="icon-btn sm"
                      title={automation.enabled ? '暂停' : '启用'}
                      onClick={() => toggleAutomation(automation.id)}
                    >
                      {automation.enabled ? <Pause size={12} /> : <Play size={12} />}
                    </button>
                    <button type="button" className="icon-btn sm" onClick={() => pushToast('运行历史已打开', 'info')}>
                      <MoreHorizontal size={13} />
                    </button>
                  </div>
                </div>
              ))}
              <button type="button" className="automation-add" onClick={() => pushToast('自动化编辑器需要触发条件与动作', 'info')}>
                <Plus size={14} /> 新建自动化
              </button>
            </div>
          )}
        </div>
      </div>

      <Modal
        open={newTaskOpen}
        onClose={() => setNewTaskOpen(false)}
        title="新建任务"
        description="任务会加入当前工作区的本地演示队列；不会执行真实命令。"
        width={470}
      >
        <div className="form-field">
          <label htmlFor="task-title">任务名称</label>
          <input
            id="task-title"
            value={taskTitle}
            onChange={(event) => setTaskTitle(event.target.value)}
            placeholder="例如：检查窄屏下的审批卡片"
            autoFocus
          />
        </div>
        <div className="form-field">
          <label htmlFor="task-agent">执行者</label>
          <input
            id="task-agent"
            className="mono"
            value={taskAgent}
            onChange={(event) => setTaskAgent(event.target.value)}
            placeholder="harness"
          />
        </div>
        <div className="form-field">
          <label htmlFor="task-detail">任务说明</label>
          <input
            id="task-detail"
            value={taskDetail}
            onChange={(event) => setTaskDetail(event.target.value)}
            placeholder="要检查什么、交付什么"
            onKeyDown={(event) => {
              if (event.key === 'Enter' && taskTitle.trim()) {
                addJob({ title: taskTitle.trim(), agent: taskAgent.trim() || 'harness', detail: taskDetail.trim() || '等待 worker 接单' })
                setNewTaskOpen(false)
                setTaskTitle('')
                setTaskDetail('')
              }
            }}
          />
        </div>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => setNewTaskOpen(false)}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!taskTitle.trim()}
            onClick={() => {
              addJob({
                title: taskTitle.trim(),
                agent: taskAgent.trim() || 'harness',
                detail: taskDetail.trim() || '等待 worker 接单',
              })
              setNewTaskOpen(false)
              setTaskTitle('')
              setTaskDetail('')
            }}
          >
            加入队列
          </button>
        </div>
      </Modal>

      <TaskLogModal
        open={logsOpen}
        jobId={logJobId}
        onClose={() => {
          setLogsOpen(false)
          setLogJobId(null)
        }}
      />
    </div>
  )
}

function TaskLogModal({
  open,
  jobId,
  onClose,
}: {
  open: boolean
  jobId: string | null
  onClose: () => void
}) {
  const jobs = useUIStore((state) => state.jobs)
  const pushToast = useUIStore((state) => state.pushToast)
  const selected = jobId ? jobs.filter((job) => job.id === jobId) : jobs
  const title = jobId ? (selected[0]?.title ?? '任务日志') : '运行日志'
  const text = selected
    .map(
      (job) =>
        `[${job.startedLabel}] ${statusLabel(job.status)} · ${job.title} · @${job.agent}\n${job.detail}`,
    )
    .join('\n\n')

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      description={jobId ? '该任务在本地的运行记录与状态变化。' : '当前工作区最近的任务事件（本地演示记录）。'}
      width={600}
    >
      <div className="task-log">
        {selected.length === 0 && <div className="inspector-empty">没有可显示的任务记录。</div>}
        {selected.map((job) => (
          <div className="task-log-block" key={job.id}>
            <div className="task-log-head">
              <span className="chip mono" data-tone={job.status === 'failed' ? 'danger' : job.status === 'running' ? 'info' : job.status === 'queued' ? 'warning' : 'success'}>
                {statusLabel(job.status)}
              </span>
              <b className="task-log-title">{job.title}</b>
              <span className="task-log-agent mono">@{job.agent}</span>
            </div>
            <div className="task-log-lines">
              <span>{job.startedLabel} · {statusLabel(job.status)}</span>
              <span>{job.detail}</span>
              <span className="mono">
                {job.durationSec}s · {compactNumber(job.tokens)} tokens · {job.kind}
              </span>
            </div>
          </div>
        ))}
      </div>
      <div className="modal-actions">
        <button
          type="button"
          className="btn"
          disabled={selected.length === 0}
          onClick={() => {
            navigator.clipboard
              .writeText(text)
              .then(() => pushToast('日志已复制', 'success'))
              .catch(() => pushToast('无法访问剪贴板', 'warning'))
          }}
        >
          复制日志
        </button>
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
