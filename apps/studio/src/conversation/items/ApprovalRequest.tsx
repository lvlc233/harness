import { clockTime } from '@new-harness/client-ui-core/format'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { ApprovalStatus, ChatApprovalItem } from '@new-harness/client-ui-core/types'
import { Icon } from '../../ui/icons'
import { Markdown } from '../Markdown'

/** 审批状态的显示文案。 */
const STATUS_LABEL: Record<ApprovalStatus, string> = {
  pending: '等待批准',
  approved: '已允许',
  denied: '已拒绝',
  always: '已允许',
  cancelled: '随本轮停止',
}

/**
 * 审批卡：命令审批与计划评审共用一张卡，按 `toolKind` 区分。
 *
 * 命令行用等宽块显示；计划原文按 markdown 排版。回应只有允许/拒绝两种，走
 * store 的 `respondApproval`（`POST /api/approval`）。处理完不保留按钮，只留
 * 状态与处理时间。
 * @param props - 一条审批卡。
 * @returns 审批卡。
 */
export function ApprovalRequest({ item }: { item: ChatApprovalItem }) {
  const respondApproval = useUIStore((state) => state.respondApproval)
  const approval = item.approval
  const isPlan = approval.toolKind === 'plan'
  const pending = approval.status === 'pending'
  const command = approval.command ?? ''
  // 命令审批的 reason 与 command 是同一段文字（归约器用命令当说明），不重复画。
  const showsReason = approval.reason.trim() !== '' && approval.reason !== command

  return (
    <section
      className="approval"
      data-kind={isPlan ? 'plan' : 'command'}
      data-pending={pending ? 'true' : undefined}
      aria-label={isPlan ? '计划评审' : '命令审批'}
    >
      <header className="approval-head">
        <span className="approval-icon" aria-hidden="true">
          <Icon name={isPlan ? 'plan' : 'terminal'} size={15} />
        </span>
        <h2 className="approval-title">{approval.title}</h2>
        <span className="approval-status" data-status={approval.status}>
          {STATUS_LABEL[approval.status]}
        </span>
      </header>
      {showsReason ? <p className="approval-reason">{approval.reason}</p> : null}
      {isPlan ? (
        <Markdown source={command} className="approval-plan" />
      ) : command === '' ? null : (
        <pre className="approval-command">{command}</pre>
      )}
      <footer className="approval-actions">
        {pending ? (
          <>
            <button
              type="button"
              className="button"
              onClick={() => respondApproval(approval.id, 'denied')}
            >
              拒绝
            </button>
            <button
              type="button"
              className="button is-primary"
              onClick={() => respondApproval(approval.id, 'approved')}
            >
              {isPlan ? '批准计划' : '允许一次'}
            </button>
          </>
        ) : (
          <span className="approval-resolved">
            {approval.resolvedAt === undefined ? '' : `处理于 ${clockTime(approval.resolvedAt)}`}
          </span>
        )}
      </footer>
    </section>
  )
}
