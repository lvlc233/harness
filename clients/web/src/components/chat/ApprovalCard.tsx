import { useEffect, useState } from 'react'
import { Check, ChevronDown, ListChecks, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import type { Approval } from '../../types'
import { useUIStore } from '../../lib/store'
import { clockTime } from '../../lib/format'

export function ApprovalCard({ approval }: { approval: Approval }) {
  const respond = useUIStore((state) => state.respondApproval)
  const isPlan = approval.toolKind === 'todo'
  const [expanded, setExpanded] = useState(isPlan)
  const pending = approval.status === 'pending'

  useEffect(() => {
    if (!pending) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || event.shiftKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (!target?.closest('input, textarea')) return
      event.preventDefault()
      respond(approval.id, 'approved')
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [approval.id, pending, respond])

  const tone =
    approval.risk === 'high' ? 'danger' : approval.risk === 'medium' ? 'warning' : 'info'

  if (!pending) {
    const approved = approval.status !== 'denied'
    const Icon = approved ? ShieldCheck : X
    return (
      <div className="approval-card resolved" data-approved={approved}>
        <span className="approval-resolved-icon">
          <Icon size={13} />
        </span>
        <span className="approval-resolved-title">
          {isPlan
            ? approved
              ? '计划已批准，开始执行'
              : '计划未执行'
            : approved
              ? approval.status === 'always'
                ? '已允许，并记住这类操作'
                : '已允许本次操作'
              : '已拒绝该操作'}
          {approval.command && <span className="mono">{approval.command}</span>}
        </span>
        <span className="approval-time">{approval.resolvedAt ? clockTime(approval.resolvedAt) : ''}</span>
      </div>
    )
  }

  return (
    <section className="approval-card" data-plan={isPlan || undefined}>
      <header className="approval-head">
        <span className="approval-icon">
          {isPlan ? <ListChecks size={15} /> : <ShieldAlert size={15} />}
        </span>
        <div className="approval-heading">
          <div className="approval-title">{approval.title}</div>
          <div className="approval-sub">
            <span className="chip" data-tone={tone} style={{ height: 18 }}>
              {isPlan ? '计划模式' : approval.risk === 'high' ? '高风险' : approval.risk === 'medium' ? '需确认' : '低风险'}
            </span>
            <span className="mono">{isPlan ? 'plan' : approval.toolKind}</span>
            <span>{isPlan ? '批准后才开始执行' : '需要你的批准'}</span>
          </div>
        </div>
      </header>

      <div className="approval-body">
        <p className="approval-reason">{approval.reason}</p>
        {approval.command && <pre className="approval-command">{approval.command}</pre>}
        {approval.detail && (
          <button
            type="button"
            className="approval-detail-toggle"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? '收起执行上下文' : '查看执行上下文'}
            <ChevronDown size={11} className={expanded ? 'open' : ''} />
          </button>
        )}
        {expanded && approval.detail && (
          <div className="approval-detail mono">
            {approval.command ? `$ ${approval.command}\n\n` : ''}
            {approval.detail}
            {'\n\n'}
            {`工具 ${approval.toolKind} · 风险 ${
              approval.risk === 'high' ? '高' : approval.risk === 'medium' ? '中' : '低'
            } · 范围 本次运行`}
            {'\n'}
            环境 本地工作区 · 写入与网络遵循当前权限模式
          </div>
        )}
      </div>

      <footer className="approval-actions">
        <button type="button" className="btn btn-sm btn-danger" onClick={() => respond(approval.id, 'denied')}>
          <X size={12} /> {isPlan ? '拒绝执行' : '拒绝'}
        </button>
        <div className="approval-spacer" />
        {!isPlan && (
          <button type="button" className="btn btn-sm" onClick={() => respond(approval.id, 'always')}>
            <Check size={12} /> 始终允许
          </button>
        )}
        <button type="button" className="btn btn-sm btn-primary" onClick={() => respond(approval.id, 'approved')}>
          {isPlan ? '批准并执行' : '允许一次'}
          <span className="approval-enter">↵</span>
        </button>
      </footer>
      <div className="approval-footnote">
        <ShieldCheck size={10} />
        {isPlan
          ? '批准后 Harness 会开始执行计划；拒绝则不修改工作区，可改目标重发。'
          : '允许一次只作用于这次运行；始终允许会记住该命令。审批记录会写入会话轨迹。'}
      </div>
    </section>
  )
}
