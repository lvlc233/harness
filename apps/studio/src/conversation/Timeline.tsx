import type { ChatItem, ChatToolItem, SessionStatus } from '@new-harness/client-ui-core/types'
import { elapsedText } from './tools'
import { useElapsed } from './useElapsed'
import { ActionLine } from './items/ActionLine'
import { ApprovalRequest } from './items/ApprovalRequest'
import { AssistantMessage } from './items/AssistantMessage'
import { NoticeLine } from './items/NoticeLine'
import { PresentLine } from './items/PresentLine'
import { ToolActivity } from './items/ToolActivity'
import { UserMessage } from './items/UserMessage'

/** 时间线里的一段：单条消息，或连续的一段工具活动。 */
type Segment =
  | { readonly kind: 'single'; readonly item: ChatItem }
  | { readonly kind: 'tools'; readonly items: readonly ChatToolItem[] }

/**
 * 把连续的工具调用合成一段，让一次运行里的多步操作有紧凑的节奏。
 * @param items - 会话里的全部消息。
 * @returns 按原顺序排列的段落。
 */
function segmentsOf(items: readonly ChatItem[]): Segment[] {
  const segments: Segment[] = []
  let run: ChatToolItem[] = []
  const flush = () => {
    if (run.length > 0) segments.push({ kind: 'tools', items: run })
    run = []
  }
  for (const item of items) {
    if (item.kind === 'tool') {
      run.push(item)
      continue
    }
    flush()
    segments.push({ kind: 'single', item })
  }
  flush()
  return segments
}

/**
 * 一条助手消息与它之前的工具：只取同一条链上紧挨着回复的那组连续工具卡，
 * 用户消息或上一条助手消息都会截断。不做语义猜测。
 * @param items - 会话里的消息数组。
 * @returns 助手消息 id → 之前连续的工具卡。
 */
function toolSourcesOf(items: readonly ChatItem[]): Map<string, readonly ChatToolItem[]> {
  const result = new Map<string, readonly ChatToolItem[]>()
  let pending: ChatToolItem[] = []
  for (const item of items) {
    if (item.kind === 'user') {
      pending = []
    } else if (item.kind === 'tool') {
      pending = [...pending, item]
    } else if (item.kind === 'assistant') {
      if (pending.length > 0) result.set(item.id, pending)
      pending = []
    }
  }
  return result
}

/**
 * 按种类渲染一条消息；`reasoning`/`plan`/`question`/`artifact` 当前没有生产者，
 * 不渲染假卡。
 * @param props - 一条消息与其可用的依据。
 * @returns 对应消息组件。
 */
function Entry({ item, sources }: { item: ChatItem; sources?: readonly ChatToolItem[] }) {
  switch (item.kind) {
    case 'user':
      return <UserMessage item={item} />
    case 'assistant':
      return <AssistantMessage item={item} sources={sources} />
    case 'tool':
      return <ToolActivity item={item} />
    case 'approval':
      return <ApprovalRequest item={item} />
    case 'notice':
      return <NoticeLine item={item} />
    case 'present':
      return <PresentLine item={item} />
    case 'action':
      return <ActionLine item={item} />
    default:
      return null
  }
}

/**
 * 会话时间线：用户消息、助手正文、工具活动、审批卡与系统提示。
 *
 * 入场的动效只发生在挂载时；之后流式增量不再重放动画。
 * @param props - 会话里的消息数组。
 * @returns 时间线。
 */
export function Timeline({ items }: { items: readonly ChatItem[] }) {
  const segments = segmentsOf(items)
  const toolSources = toolSourcesOf(items)
  return (
    <div className="timeline" role="log" aria-label="对话">
      {segments.map((segment, index) =>
        segment.kind === 'tools' ? (
          <div className="tool-group" key={segment.items[0]?.id ?? `tools-${index}`}>
            {segment.items.map((item) => (
              <ToolActivity key={item.id} item={item} />
            ))}
          </div>
        ) : (
          <Entry key={segment.item.id} item={segment.item} sources={toolSources.get(segment.item.id)} />
        ),
      )}
    </div>
  )
}

/** 运行状态行的属性。 */
export interface RunStatusProps {
  /** 会话状态。 */
  readonly status: SessionStatus
  /** 本轮开始时间。 */
  readonly startedAt?: number
}

/**
 * 时间线末尾的运行状态：运行中显示已用时间，等待时说明在等审批。
 *
 * 状态来自 store 的会话状态，不是本地计时猜测；停止后这一行立即消失。
 * @param props - 会话状态与开始时间。
 * @returns 状态行；没有运行中的轮次时为 null。
 */
export function RunStatus({ status, startedAt }: RunStatusProps) {
  const elapsed = useElapsed(startedAt, status === 'running')
  if (status !== 'running' && status !== 'waiting') return null
  return (
    <div className="run-status" role="status">
      <span className="run-dot" data-waiting={status === 'waiting' ? 'true' : undefined} aria-hidden="true" />
      <span>{status === 'running' ? '正在运行' : '等待你的批准'}</span>
      {elapsed === undefined ? null : <span className="run-elapsed mono">{elapsedText(elapsed)}</span>}
    </div>
  )
}
