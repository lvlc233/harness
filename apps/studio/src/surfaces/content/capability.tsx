import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  actionBlockerOf,
  capabilityErrorText,
  readActionOf,
  requiredFieldsOf,
} from '../../runtime/capability'
import type {
  ActionReceipt,
  ActivationRecord,
  CapabilityActionDescriptor,
  CapabilityDescriptor,
  SettlementRow,
} from '../../runtime/capability'
import {
  SETTLEMENT_LABEL,
  SETTLEMENT_TONE,
  activationBlockerOf,
  activationIn,
  useCapabilityHost,
} from '../../runtime/capability-host'
import type { CapabilityHostFacts } from '../../runtime/capability-host'
import type { SurfaceDef } from '../../runtime/surfaces'
import { Icon } from '../../ui/icons'
import {
  Action,
  Chip,
  Empty,
  Failure,
  KeyValues,
  Loading,
  Section,
} from './shared'

/** 一次在试用里的动作，用来在保留后让用户决定要不要再做一次。 */
interface TrialActionView {
  readonly actionId: string
  readonly args: Record<string, unknown>
  readonly label: string
}

/** 记录里的字符串 id；不是记录或没有 id 时 undefined。 */
function recordIdOf(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const id = (value as Record<string, unknown>).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * 在动作结果里按 id 找一条记录的正文；找不到时 undefined。
 * 只用来在确认行里把“对象”说清楚，不做业务假设。
 */
function findRecordText(value: unknown, id: string): string | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const hit = findRecordText(entry, id)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (record.id === id) return textOfRecord(record)
  for (const entry of Object.values(record)) {
    const hit = findRecordText(entry, id)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** 确认凭据的剩余时间；过期后执行由宿主拒绝。 */
function confirmationRemainingText(remainingMs: number): string {
  if (remainingMs <= 0) return '凭据已过期；执行会被宿主拒绝'
  const total = Math.floor(remainingMs / 1000)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return minutes === 0 ? `凭据剩 ${seconds} 秒` : `凭据剩 ${minutes}:${String(seconds).padStart(2, '0')}`
}

/** 动作影响的界面说法；只翻译声明，不推断。 */
function effectTextOf(effects: readonly string[]): string {
  const labels: string[] = []
  if (effects.includes('read')) labels.push('只读')
  if (effects.includes('write-state')) labels.push('会写状态')
  if (effects.includes('external')) labels.push('会留下外部痕迹')
  if (effects.includes('destructive')) labels.push('不可撤销')
  return labels.length === 0 ? '没有声明影响' : labels.join(' · ')
}
function clockOf(at: number): string {
  return new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
}

/** 把剩余租期写成短句；不推断宿主会不会结算，只陈述事实。 */
function remainingText(remainingMs: number): string {
  if (remainingMs <= 0) return '已到期，下一次查询由宿主结算'
  const total = Math.floor(remainingMs / 1000)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return minutes === 0 ? `剩 ${seconds} 秒` : `剩 ${minutes}:${String(seconds).padStart(2, '0')}`
}

/** 范围的界面说法；范围是 host 事实，不按布局起名。 */
function scopeText(record: Pick<ActivationRecord, 'scope' | 'target'>): string {
  if (record.scope === 'conversation') return `只在这个对话里（${record.target}）`
  if (record.scope === 'home') return `在这个家目录（${record.target}）`
  return `整个应用（${record.target}）`
}

/** 动作影响的界面说法；只翻译声明，不推断。 */
function effectLabels(action: CapabilityActionDescriptor): string {
  return effectTextOf(action.effects)
}

/**
 * 从一条记录里取给人看的短文本。
 *
 * `id` / `*Id` 这类字段是标识，不是内容；先排除它们，再取最长的字符串。记录没有
 * 这类字段时取最长的字符串。字段名由数据决定，不按能力写死。
 */
function textOfRecord(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const identifierKeys = new Set(Object.keys(record).filter((key) => key === 'id' || key.endsWith('Id')))
  let longest: string | undefined
  let fallback: string | undefined
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== 'string' || entry.trim() === '') continue
    if (fallback === undefined || entry.length > fallback.length) fallback = entry
    if (identifierKeys.has(key)) continue
    if (longest === undefined || entry.length > longest.length) longest = entry
  }
  return longest ?? fallback
}

/** 把结果里的数组按记录列表显示；字段名由数据决定，不按能力写死。 */
function RecordList({ value }: { value: readonly unknown[] }) {
  if (value.length === 0) return <p className="sf-note">空。</p>
  return (
    <div className="sf-card">
      {value.map((entry, index) => {
        const id = recordIdOf(entry)
        return (
          <div className="sf-row sf-row-block" key={index}>
            <span className="sf-row-note" title={JSON.stringify(entry)}>
              {textOfRecord(entry) ?? JSON.stringify(entry)}
            </span>
            {id === undefined ? null : <span className="sf-row-meta sf-mono">{id}</span>}
          </div>
        )
      })}
    </div>
  )
}

/**
 * 通用结果视图：数组按记录列表，纯标量对象按事实表，其余按键展开。
 * @param props - 动作返回的结果。
 * @returns 结果内容。
 */
function ResultView({ value }: { value: unknown }): ReactNode {
  if (value === undefined || value === null) return <p className="sf-note">这个动作没有返回内容。</p>
  if (typeof value === 'string') return <p className="sf-row-note">{value}</p>
  if (typeof value === 'number' || typeof value === 'boolean') return <p className="sf-mono">{String(value)}</p>
  if (Array.isArray(value)) return <RecordList value={value} />
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    const flat = entries.every(([, entry]) => entry === null || typeof entry !== 'object')
    if (flat) {
      return (
        <KeyValues
          rows={entries.map(([key, entry]) => ({
            label: key,
            value: entry === null ? 'null' : String(entry),
            mono: true,
          }))}
        />
      )
    }
    return (
      <div className="cap-result">
        {entries.map(([key, entry]) => (
          <div className="cap-result-field" key={key}>
            <span className="sf-meta-text">{key}</span>
            <ResultView value={entry} />
          </div>
        ))}
      </div>
    )
  }
  return <p className="sf-row-note">{String(value)}</p>
}

/**
 * 一个能力的表面：只画宿主报告的激活、租约、结算与动作回执。
 *
 * 试用与已留下分开标记；保留是显式按钮，结束试用也是请求。动作与输入按 manifest
 * 生成，所以新增能力只需要 manifest/projection，不需要改这里。
 *
 * @param props - 能力 id。
 * @returns 能力表面。
 */
export function CapabilitySurface({ capabilityId }: { capabilityId: string }) {
  const host = useCapabilityHost()
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [busy, setBusy] = useState<string>()
  const [rowError, setRowError] = useState<string>()
  const [receipt, setReceipt] = useState<ActionReceipt>()
  const [contentReceipt, setContentReceipt] = useState<ActionReceipt>()
  const [contentError, setContentError] = useState<string>()
  const [contentLoading, setContentLoading] = useState(false)
  const [contentNonce, setContentNonce] = useState(0)
  const [inputs, setInputs] = useState<Record<string, Record<string, string>>>({})

  // 倒计时用本地时钟加宿主偏移；不自己算“应该过期”。
  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const state = host.state
  const capability = state?.catalog.find((entry) => entry.id === capabilityId)
  const now = nowTick + host.clockOffset

  const activations = useMemo(() => {
    if (state === undefined) return []
    return [...state.active, ...state.previews].filter((record) => record.capabilityId === capabilityId)
  }, [state, capabilityId])

  // 当前对话里正在生效的激活：优先这条对话，其次 home/application 的长期激活。
  const current = useMemo(
    () => activationIn(state, host.holderId, host.hostSessionId, capabilityId),
    [state, host.holderId, host.hostSessionId, capabilityId],
  )

  const trial = current?.status === 'preview' ? current : undefined
  const trialBlocker = trial === undefined ? undefined : activationBlockerOf(trial, host)
  const readAction = capability === undefined ? undefined : readActionOf(capability)
  const trialAction: TrialActionView | undefined = current === undefined
    ? undefined
    : host.trialActions[current.id]

  // 打开有激活的面板时自动读一次内容；动作执行后 contentNonce 换新再读。
  const readId = readAction?.id
  useEffect(() => {
    if (current === undefined || readId === undefined) return
    let alive = true
    setContentLoading(true)
    setContentError(undefined)
    void host.invoke(current.id, readId, {}).then(
      (next) => {
        if (!alive) return
        if (next.status === 'done') {
          setContentReceipt(next)
        } else {
          setContentError(next.error?.message ?? `读取内容的状态是 ${next.status}。`)
        }
      },
      (error: unknown) => {
        if (!alive) return
        setContentError(capabilityErrorText(error))
      },
    ).finally(() => {
      if (alive) setContentLoading(false)
    })
    return () => {
      alive = false
    }
  }, [current?.id, current?.status, readId, contentNonce, host.revision, host.invoke])

  // 换了一条激活时丢掉旧的读取结果，避免把上一条试用的内容显示成当前内容。
  useEffect(() => {
    setContentReceipt(undefined)
    setContentError(undefined)
    setRowError(undefined)
  }, [current?.id, current?.status])

  const openTrial = useCallback(async () => {
    setBusy('preview')
    setRowError(undefined)
    try {
      await host.preview(capabilityId)
      setReceipt(undefined)
    } catch (error) {
      setRowError(capabilityErrorText(error))
    } finally {
      setBusy(undefined)
    }
  }, [host, capabilityId])

  const keepTrial = useCallback(async (record: ActivationRecord) => {
    setBusy('keep')
    setRowError(undefined)
    try {
      await host.keep(record.id)
    } catch (error) {
      setRowError(capabilityErrorText(error))
    } finally {
      setBusy(undefined)
    }
  }, [host])

  const endTrial = useCallback(async (record: ActivationRecord) => {
    setBusy('cancel')
    setRowError(undefined)
    try {
      await host.cancel(record.id, 'user-ended-trial')
    } catch (error) {
      setRowError(capabilityErrorText(error))
    } finally {
      setBusy(undefined)
    }
  }, [host])

  const runAction = useCallback(async (action: CapabilityActionDescriptor) => {
    if (current === undefined) return
    const blocker = actionBlockerOf(action)
    if (blocker !== undefined) {
      setRowError(blocker)
      return
    }
    const fields = requiredFieldsOf(action)
    const args: Record<string, unknown> = {}
    const values = inputs[action.id] ?? {}
    for (const field of fields) {
      const raw = values[field.key] ?? ''
      if (field.type === 'number') {
        if (raw.trim() === '') {
          setRowError(`「${action.title}」需要 ${field.key}。`)
          return
        }
        args[field.key] = Number(raw)
      } else if (field.type === 'boolean') {
        args[field.key] = raw === 'true'
      } else {
        if (raw.trim() === '') {
          setRowError(`「${action.title}」需要 ${field.key}。`)
          return
        }
        args[field.key] = raw
      }
    }
    setBusy(action.id)
    setRowError(undefined)
    try {
      const next = await host.invoke(current.id, action.id, args)
      if (next.status === 'confirmation_required') {
        // 宿主签发了确认凭据：确认行由 provider 的 confirmation 驱动，这里不报错也不执行。
        return
      }
      if (next.status !== 'done') {
        if (action.id === readId) {
          setContentError(next.error?.message ?? `读取内容的状态是 ${next.status}。`)
        } else {
          setReceipt(next)
          setRowError(next.error?.message ?? `回执状态是 ${next.status}。`)
        }
        return
      }
      if (action.id === readId) {
        setContentReceipt(next)
        setContentError(undefined)
      } else {
        setReceipt(next)
      }
      if (action.effects.includes('write-state')) setContentNonce((value) => value + 1)
    } catch (error) {
      setRowError(capabilityErrorText(error))
    } finally {
      setBusy(undefined)
    }
  }, [host, current, inputs])

  const replayTrial = useCallback(async () => {
    if (trialAction === undefined || current === undefined || current.status !== 'active') return
    setBusy('replay')
    setRowError(undefined)
    try {
      const next = await host.invoke(current.id, trialAction.actionId, trialAction.args)
      setReceipt(next)
      if (next.status !== 'done') {
        setRowError(next.error?.message ?? `回执状态是 ${next.status}。`)
        return
      }
      host.dismissTrialAction(current.id)
      setContentNonce((value) => value + 1)
    } catch (error) {
      setRowError(capabilityErrorText(error))
    } finally {
      setBusy(undefined)
    }
  }, [host, current, trialAction])

  /** 执行确认行；token 由宿主判定，失败显示宿主原文。 */
  const confirmAction = useCallback(async () => {
    if (host.confirmation === undefined) return
    setBusy('confirm')
    setRowError(undefined)
    try {
      const next = await host.confirm()
      if (next.status !== 'done') {
        setRowError(next.error?.message ?? `回执状态是 ${next.status}。`)
        return
      }
      setReceipt(next)
      setContentNonce((value) => value + 1)
    } catch (error) {
      setRowError(capabilityErrorText(error))
    } finally {
      setBusy(undefined)
    }
  }, [host])

  /** 取消确认行：不发执行请求，凭据由宿主自己过期。 */
  const cancelConfirmation = useCallback(() => {
    host.cancelConfirmation()
    setRowError(undefined)
  }, [host])

  if (state === undefined) {
    if (host.attachError !== undefined) {
      return <Failure message={host.attachError} onRetry={host.retryAttach} retryLabel="重新接入" />
    }
    if (host.stateError !== undefined) {
      return <Failure message={host.stateError} onRetry={host.refresh} />
    }
    return <Loading />
  }

  if (capability === undefined) {
    return (
      <Empty
        title="宿主目录里没有这个能力"
        detail={`宿主报告的 catalog 里没有 ${capabilityId}。`}
      />
    )
  }

  const settlements = state.settlements
    .filter((row) => row.capabilityId === capabilityId)
    .slice()
    .sort((left, right) => right.at - left.at)
  const expiredCount = state.expired.filter((row) => row.capabilityId === capabilityId).length

  // 确认行的事实：对象、范围、后果全部来自宿主签发的凭据与动作声明。
  const confirmation = host.confirmation
  const confirmationObject = confirmation === undefined
    ? ''
    : Object.entries(confirmation.args)
      .map(([key, value]) => {
        const raw = typeof value === 'string' ? value : JSON.stringify(value)
        const matched = typeof value === 'string' ? findRecordText(contentReceipt?.result, value) : undefined
        return matched === undefined ? `${key}：${raw}` : `${key}：「${matched}」（${raw}）`
      })
      .join('；')
  const confirmationScope = confirmation === undefined
    ? ''
    : confirmation.scope === undefined
      ? '宿主没有报告这条激活的范围'
      : scopeText({ scope: confirmation.scope, target: confirmation.target ?? '' })
  const confirmationRemaining = confirmation === undefined ? 0 : confirmation.expiresAt - now

  return (
    <div className="sf-root">
      {capability.description === undefined ? null : (
        <p className="sf-note">{capability.description}</p>
      )}

      {host.attachError === undefined ? null : (
        <Failure message={host.attachError} onRetry={host.retryAttach} retryLabel="重新接入" />
      )}
      {host.stateError === undefined ? null : (
        <p className="sf-note" data-tone="error">
          最近一次读状态失败：{host.stateError}；下面是上一次读到的快照。
        </p>
      )}
      {rowError === undefined ? null : (
        <div className="sf-error" role="alert">
          <Icon name="alert" size={15} />
          <p className="sf-error-text">{rowError}</p>
        </div>
      )}

      <Section
        title="现在"
        hint={trial === undefined ? undefined : '试用中'}
        actions={
          current === undefined ? (
            <Action icon="play" busy={busy === 'preview'} onClick={() => void openTrial()}>
              试用一下
            </Action>
          ) : undefined
        }
      >
        {activations.length === 0 ? (
          <Empty
            icon="bolt"
            title="还没有在这里用过"
            detail={`宿主目录里有这个能力，但这条对话里还没有它的激活记录。先试用一下。`}
          />
        ) : (
          <div className="sf-card">
            {activations.map((record) => (
              <ActivationRow
                key={record.id}
                record={record}
                now={now}
                host={host}
                busy={busy}
                onKeep={() => void keepTrial(record)}
                onCancel={() => void endTrial(record)}
              />
            ))}
          </div>
        )}
        {activations.length > 0 && current === undefined ? (
          <p className="sf-note" data-tone="warning">
            上面的记录都不属于当前对话或当前壳，界面不能直接对它们操作。
          </p>
        ) : null}
        {trial !== undefined && trialBlocker === undefined ? (
          <p className="sf-note" data-tone="warning">
            试用里的操作只进这次试用；结束或到期都不会留下。留下以后，这里会按已留下的状态重新读取。
          </p>
        ) : null}
      </Section>

      {confirmation === undefined ? null : (
        <Section title="等待确认" hint={confirmationRemainingText(confirmationRemaining)}>
          <div className="sf-card">
            <div className="sf-row sf-row-block">
              <div className="sf-row-head">
                <div className="sf-row-body">
                  <div className="sf-row-title">
                    <Chip tone="warning">需要确认</Chip>
                    <span>{confirmation.actionTitle}</span>
                  </div>
                  <span className="sf-row-meta">{confirmation.message}</span>
                  <span className="sf-row-meta">对象：{confirmationObject === '' ? '没有参数' : confirmationObject}</span>
                  <span className="sf-row-meta">范围：{confirmationScope}</span>
                  <span className="sf-row-meta">后果：{effectTextOf(confirmation.effects)}</span>
                  <span className="sf-row-note">
                    确认后动作立即执行；取消不发执行请求，凭据由宿主自己过期。
                  </span>
                </div>
                <div className="sf-row-actions">
                  <Action tone="primary" busy={busy === 'confirm'} onClick={() => void confirmAction()}>
                    执行
                  </Action>
                  <Action onClick={cancelConfirmation}>取消</Action>
                </div>
              </div>
            </div>
          </div>
        </Section>
      )}

      {current !== undefined && trialAction !== undefined && current.status === 'active' ? (
        <Section title="试用里的操作">
          <p className="sf-note">
            刚才在试用里做的「{trialAction.label}」没有带过来。要按已留下的状态再做一次吗？
          </p>
          <div className="sf-row-actions">
            <Action tone="primary" busy={busy === 'replay'} onClick={() => void replayTrial()}>
              再做一次
            </Action>
            <Action onClick={() => host.dismissTrialAction(current.id)}>不用了</Action>
          </div>
        </Section>
      ) : null}

      <Section
        title="内容"
        hint={current === undefined ? undefined : current.status === 'preview' ? '试用副本' : '已留下'}
        actions={
          readAction === undefined || current === undefined ? undefined : (
            <Action
              icon="refresh"
              busy={busy === readAction.id || contentLoading}
              onClick={() => void runAction(readAction)}
            >
              {readAction.title}
            </Action>
          )
        }
      >
        {current === undefined ? (
          <p className="sf-note">没有激活记录，读不到这个能力的内容。</p>
        ) : contentLoading && contentReceipt === undefined ? (
          <Loading rows={2} />
        ) : contentError !== undefined ? (
          <Failure message={contentError} onRetry={() => setContentNonce((value) => value + 1)} />
        ) : contentReceipt === undefined ? (
          <p className="sf-note">还没有读到内容。</p>
        ) : (
          <>
            {contentReceipt.receipt === undefined ? null : (
              <p className="sf-row-meta">{contentReceipt.receipt}</p>
            )}
            <ResultView value={contentReceipt.result} />
          </>
        )}
      </Section>

      <Section title="动作" hint="按宿主声明的 manifest 生成">
        <div className="sf-card">
          {capability.actions.map((action) => (
            <ActionRow
              key={action.id}
              action={action}
              disabled={current === undefined}
              disabledReason={current === undefined ? '先试用或留下这个能力，才有可执行的激活。' : undefined}
              busy={busy === action.id}
              values={inputs[action.id] ?? {}}
              onChange={(key, value) => setInputs((previous) => ({
                ...previous,
                [action.id]: { ...(previous[action.id] ?? {}), [key]: value },
              }))}
              onRun={() => void runAction(action)}
            />
          ))}
        </div>
        {receipt === undefined ? null : (
          <div className="cap-receipt">
            <p className="sf-row-meta">
              {receipt.receipt ?? `回执状态：${receipt.status}`}
              {receipt.stateVersion === undefined ? '' : ` · 状态版本 ${receipt.stateVersion}`}
            </p>
            <ResultView value={receipt.result} />
          </div>
        )}
      </Section>

      <Section
        title="发生过"
        hint={expiredCount === 0 ? undefined : `到期 ${expiredCount} 次`}
      >
        {settlements.length === 0 ? (
          <p className="sf-note">还没有结束的试用。</p>
        ) : (
          <div className="sf-card">
            {settlements.map((row) => (
              <SettlementRowView key={`${row.activationId}-${row.at}-${row.outcome}`} row={row} />
            ))}
          </div>
        )}
      </Section>

      <details className="sf-details">
        <summary>宿主事实</summary>
        <KeyValues
          rows={[
            { label: '壳', value: host.holderId, mono: true },
            { label: '接入', value: state.attached.length === 0 ? '没有接入的壳' : state.attached.join('、'), mono: true },
            { label: '默认租期', value: `${Math.round(state.leaseMs / 60_000)} 分钟` },
            { label: '宿主时间', value: clockOf(state.serverTime), mono: true },
            { label: '本次接入', value: host.reclaimed ? '接管了上一个页面实例的壳' : '新接入' },
            { label: '包内容', value: capability.packageHash.slice(0, 16), mono: true },
            ...(host.hostSessionId === undefined
              ? []
              : [{ label: '宿主当前对话', value: host.hostSessionId, mono: true }]),
            ...(host.hostSessionError === undefined
              ? []
              : [{ label: '读当前对话失败', value: host.hostSessionError }]),
            ...(host.hostd === undefined
              ? []
              : [{ label: 'hostd', value: `${host.hostd.url}${host.hostd.pid === undefined ? '' : ` · pid ${host.hostd.pid}`}`, mono: true }]),
            ...(host.hostdError === undefined ? [] : [{ label: '重新发现失败', value: host.hostdError }]),
            { label: '能力事件流', value: host.stream === 'live' ? '已连接' : '重连中' },
            ...(host.heartbeatError === undefined ? [] : [{ label: '心跳失败', value: host.heartbeatError }]),
          ]}
        />
      </details>
    </div>
  )
}

/** 一条激活记录的展示行；试用行带显式的保留与结束按钮。 */
function ActivationRow({ record, now, host, busy, onKeep, onCancel }: {
  readonly record: ActivationRecord
  readonly now: number
  readonly host: CapabilityHostFacts
  readonly busy?: string
  readonly onKeep: () => void
  readonly onCancel: () => void
}) {
  const preview = record.status === 'preview'
  const blocker = preview ? activationBlockerOf(record, host) : undefined
  const remaining = record.expiresAt === undefined ? undefined : record.expiresAt - now
  return (
    <div className="sf-row sf-row-block">
      <div className="sf-row-head">
        <div className="sf-row-body">
          <div className="sf-row-title">
            <Chip tone={preview ? 'accent' : 'success'}>{preview ? '试用' : '已留下'}</Chip>
            <span>{scopeText(record)}</span>
          </div>
          <span className="sf-row-meta">
            {preview ? '租约' : '激活'}
            {' · '}
            {clockOf(record.createdAt)} 由 {record.createdBy === 'user' ? '你' : 'agent'} 发起
            {preview && remaining !== undefined ? ` · ${remainingText(remaining)}` : ''}
            {preview && record.holderId !== undefined ? ` · 持有 ${record.holderId}` : ''}
            {record.leaseEnd === undefined ? '' : ` · ${SETTLEMENT_LABEL[record.leaseEnd.outcome]}于 ${clockOf(record.leaseEnd.at)}`}
          </span>
          {blocker === undefined ? null : <span className="sf-note">{blocker}</span>}
          {preview && blocker === undefined ? (
            <span className="sf-note">
              这里现在只有试用：操作只进这次试用，不会保存。
            </span>
          ) : null}
        </div>
        {preview && blocker === undefined ? (
          <div className="sf-row-actions">
            <Action tone="primary" busy={busy === 'keep'} onClick={onKeep}>留下</Action>
            <Action busy={busy === 'cancel'} onClick={onCancel}>结束试用</Action>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** 一个动作的通用表单：按 manifest 的必填原始类型生成输入。 */
function ActionRow({ action, disabled, disabledReason, busy, values, onChange, onRun }: {
  readonly action: CapabilityActionDescriptor
  readonly disabled: boolean
  readonly disabledReason?: string
  readonly busy: boolean
  readonly values: Record<string, string>
  readonly onChange: (key: string, value: string) => void
  readonly onRun: () => void
}) {
  const fields = requiredFieldsOf(action)
  const blocker = actionBlockerOf(action)
  const reason = disabled ? disabledReason : blocker
  return (
    <div className="sf-row sf-row-block">
      <div className="sf-row-head">
        <div className="sf-row-body">
          <div className="sf-row-title">
            {action.title}
            <span className="sf-row-meta">{effectLabels(action)}</span>
          </div>
          {action.description === undefined ? null : <span className="sf-row-note">{action.description}</span>}
          {reason === undefined ? null : <span className="sf-note" data-tone="warning">{reason}</span>}
          {fields.length === 0 || reason !== undefined ? null : (
            <div className="cap-inputs">
              {fields.map((field) => (
                <label className="sf-field" key={field.key}>
                  <span>{field.key}</span>
                  <input
                    className="sf-input"
                    type={field.type === 'number' ? 'number' : 'text'}
                    value={values[field.key] ?? ''}
                    placeholder={field.type === 'boolean' ? 'true / false' : field.key}
                    onChange={(event) => onChange(field.key, event.target.value)}
                  />
                </label>
              ))}
            </div>
          )}
        </div>
        <div className="sf-row-actions">
          <Action
            icon="play"
            busy={busy}
            disabled={disabled || blocker !== undefined}
            onClick={onRun}
          >
            执行
          </Action>
        </div>
      </div>
    </div>
  )
}

/** 一条结算结果；到期单独标出来。 */
function SettlementRowView({ row }: { readonly row: SettlementRow }) {
  return (
    <div className="sf-row sf-row-block">
      <div className="sf-row-head">
        <div className="sf-row-body">
          <div className="sf-row-title">
            <Chip tone={SETTLEMENT_TONE[row.outcome]}>{SETTLEMENT_LABEL[row.outcome]}</Chip>
            <span>{scopeText(row)}</span>
          </div>
          <span className="sf-row-meta">
            {clockOf(row.at)} · {row.actor === 'host' ? '宿主' : row.actor === 'user' ? '你' : 'agent'} · {row.reason}
          </span>
        </div>
      </div>
    </div>
  )
}

/** 动态注册的表面：每个能力一个，标题与形态来自它的 manifest。 */
export function capabilitySurfaceComponent(capabilityId: string): SurfaceDef['component'] {
  return function CapabilitySurfaceEntry() {
    return <CapabilitySurface capabilityId={capabilityId} />
  }
}

/** 给目录里的每个能力生成一个可召唤表面；目录为空时返回空。 */
export function capabilitySurfaceDefsOf(capabilities: readonly CapabilityDescriptor[]): readonly SurfaceDef[] {
  return capabilities.map((capability) => {
    const declared = capability.surfaces[0]
    const kind = declared?.kind === 'sheet' || declared?.kind === 'stage' ? declared.kind : 'panel'
    return {
      id: `capability:${capability.id}`,
      title: declared?.title ?? capability.title,
      kind,
      group: '在这里的东西',
      icon: 'bolt',
      keywords: ['能力', capability.title, capability.id],
      component: capabilitySurfaceComponent(capability.id),
    }
  })
}
