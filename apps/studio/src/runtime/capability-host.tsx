import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  CAPABILITY_EVENTS_PATH,
  attachStudioHolder,
  cancelCapabilityActivation,
  capabilityErrorText,
  confirmCapabilityAction,
  detachOnPageHide,
  invokeCapabilityAction,
  issueCapabilityGesture,
  keepCapabilityActivation,
  readCapabilityState,
  readHostSessionId,
  readHostdInfo,
  resolveCapabilityIntent,
  sendHolderHeartbeat,
  startCapabilityPreview,
  studioHolderId,
} from './capability'
import type {
  ActionReceipt,
  ActivationRecord,
  CapabilityIntent,
  CapabilityState,
  HostdInfo,
  SettlementRow,
} from './capability'

/**
 * 壳对 host 事实的只读视图与请求入口。
 *
 * 这里只有一次 attach、一次轮询与几个请求：壳不记录激活、不算租约、不推断结算。
 * 轮询读到的 `serverTime` 用来对齐倒计时，`clockOffset` 是唯一的时间校正。
 */
export interface CapabilityHostFacts {
  /** 这个壳在 host 上的标识；同一标签页刷新保持不变。 */
  readonly holderId: string
  /** 最近一次读到的宿主快照；还没读到时为 undefined。 */
  readonly state?: CapabilityState
  /** 读快照失败的原文；有旧数据时仍然显示旧数据。 */
  readonly stateError?: string
  /** 接入失败的原文。 */
  readonly attachError?: string
  /** 这次接入是否接管了上一个页面实例留下的壳。 */
  readonly reclaimed: boolean
  /** 宿主当前会话 id；preview 的对话目标必须与它一致。 */
  readonly hostSessionId?: string
  /** 读宿主当前会话失败的原因。 */
  readonly hostSessionError?: string
  /** 最近一次重新发现到的 hostd；连不上时为 undefined。 */
  readonly hostd?: HostdInfo
  /** 重新发现 hostd 失败的原因。 */
  readonly hostdError?: string
  /** 最近一次心跳失败的原因；成功时清空。 */
  readonly heartbeatError?: string
  /** 能力事件流的连接状态。 */
  readonly stream: 'connecting' | 'live'
  /** 宿主时间与本地时间的差（宿主时间 - 本地时间）。 */
  readonly clockOffset: number
  /** 每次改过宿主事实后递增；表面据此重读内容。 */
  readonly revision: number
  /** 这个壳在试用里做过的写动作，按激活 id 记住；保留后用来问要不要再做一次。 */
  readonly trialActions: Readonly<Record<string, TrialAction>>
  /** 丢弃一条试用动作的记录。 */
  readonly dismissTrialAction: (activationId: string) => void
  /** 宿主签发、还没执行的确认；确认行显示它。 */
  readonly confirmation?: PendingConfirmation
  /** 执行一条待确认动作；token 由宿主判定，失败返回原文。 */
  readonly confirm: () => Promise<ActionReceipt>
  /** 放弃待确认动作：只在壳里丢掉 token，不发执行请求。 */
  readonly cancelConfirmation: () => void
  /** 立即重读一次快照。 */
  readonly refresh: () => void
  /** 读一次最新快照并返回它（动作执行前用它拿准确目标，不依赖轮询慢一拍的值）。 */
  readonly readNow: () => Promise<{ readonly state: CapabilityState; readonly session: string | undefined }>
  /** 重新接入宿主（接入失败后的重试）。 */
  readonly retryAttach: () => void
  /** 请宿主为这个能力发一条试用租约。 */
  readonly preview: (capabilityId: string) => Promise<ActivationRecord>
  /** 显式保留一条试用。 */
  readonly keep: (activationId: string) => Promise<ActivationRecord>
  /** 结束一条试用。 */
  readonly cancel: (activationId: string, reason: string) => Promise<ActivationRecord>
  /** 在一条激活里执行动作。 */
  readonly invoke: (activationId: string, actionId: string, args: Record<string, unknown>) => Promise<ActionReceipt>
  /** 让宿主判定一句话是不是能力动作。 */
  readonly resolve: (message: string, context?: string) => Promise<CapabilityIntent>
}

const CapabilityHostContext = createContext<CapabilityHostFacts | undefined>(undefined)

/** 一次在试用里做过的写动作。 */
export interface TrialAction {
  readonly activationId: string
  readonly actionId: string
  readonly args: Record<string, unknown>
  readonly label: string
}

/**
 * 待确认的动作：宿主返回 confirmation_required 时的完整凭据与展示事实。
 *
 * 这些不是壳的状态：token 与过期时间来自宿主回执；scope/target 是签发时那条激活
 * 的事实副本，用来在激活已经消失后仍能把“对象/范围/后果”说清楚。
 */
export interface PendingConfirmation {
  readonly token: string
  readonly activationId: string
  readonly capabilityId: string
  readonly actionId: string
  readonly actionTitle: string
  readonly args: Record<string, unknown>
  /** 宿主给的确认说明（例如“删除后不能恢复”）。 */
  readonly message: string
  readonly expiresAt: number
  /** 动作声明的影响；确认行把它与说明一起写清“后果”。 */
  readonly effects: readonly string[]
  readonly scope?: ActivationRecord['scope']
  readonly target?: string
  /** 签发确认手势要用的 record id：conversation 用激活目标，其它范围用当前 record。 */
  readonly recordId?: string
}

/** 读能力宿主事实；必须在 `CapabilityHostProvider` 内使用。 */
export function useCapabilityHost(): CapabilityHostFacts {
  const facts = useContext(CapabilityHostContext)
  if (facts === undefined) throw new Error('useCapabilityHost() 必须在 CapabilityHostProvider 内使用')
  return facts
}

export interface CapabilityHostProviderProps {
  readonly children: ReactNode
}

/**
 * 接入宿主并持续读它的状态快照。
 *
 * 页面关闭时请宿主让壳离开；刷新时同一个 holderId 重新接入，上一个页面实例的
 * 试用由 host 结算。这两个动作都不改壳里的状态——壳没有可改的激活状态。
 *
 * @param props - 子节点。
 * @returns 提供能力事实的上下文。
 */
export function CapabilityHostProvider({ children }: CapabilityHostProviderProps) {
  const holderId = useMemo(studioHolderId, [])
  const [state, setState] = useState<CapabilityState>()
  const [stateError, setStateError] = useState<string>()
  const [attachError, setAttachError] = useState<string>()
  const [reclaimed, setReclaimed] = useState(false)
  const [hostSessionId, setHostSessionId] = useState<string>()
  const [hostSessionError, setHostSessionError] = useState<string>()
  const [clockOffset, setClockOffset] = useState(0)
  const [revision, setRevision] = useState(0)
  const [trialActions, setTrialActions] = useState<Record<string, TrialAction>>({})
  const [confirmation, setConfirmation] = useState<PendingConfirmation>()
  const [hostd, setHostd] = useState<HostdInfo>()
  const [hostdError, setHostdError] = useState<string>()
  const [heartbeatError, setHeartbeatError] = useState<string>()
  const [stream, setStream] = useState<'connecting' | 'live'>('connecting')
  const disposed = useRef(false)
  const stateRef = useRef<CapabilityState | undefined>(undefined)
  stateRef.current = state
  const [nonce, setNonce] = useState(0)
  const [attachNonce, setAttachNonce] = useState(0)
  const refresh = useCallback(() => setNonce((value) => value + 1), [])

  const load = useCallback(async (signal?: AbortSignal): Promise<void> => {
    // 先读 record：状态只列当前 record 的 conversation 激活；读不到时按不过滤读，
    // 由表面把“不属于当前对话”的记录标出来。
    let session: string | undefined
    try {
      session = await readHostSessionId(signal)
      if (disposed.current) return
      setHostSessionId(session)
      setHostSessionError(undefined)
    } catch (error) {
      if (disposed.current) return
      setHostSessionError(capabilityErrorText(error))
    }
    const next = await readCapabilityState(signal, session)
    if (disposed.current) return
    setState(next)
    setStateError(undefined)
    setClockOffset(next.serverTime - Date.now())
  }, [])

  useEffect(() => {
    disposed.current = false
    let alive = true
    void attachStudioHolder(holderId).then(
      (outcome) => {
        if (!alive) return
        setReclaimed(outcome.reclaimed)
        setAttachError(undefined)
      },
      (error: unknown) => {
        if (!alive) return
        setAttachError(capabilityErrorText(error))
      },
    )
    return () => {
      alive = false
      disposed.current = true
    }
  }, [holderId, attachNonce])

  // 关闭页面时请宿主让壳离开：host 据此结算这个壳持有的试用。
  useEffect(() => {
    const onPageHide = (): void => detachOnPageHide(holderId)
    window.addEventListener('pagehide', onPageHide)
    return () => window.removeEventListener('pagehide', onPageHide)
  }, [holderId])

  useEffect(() => {
    let alive = true
    let timer: number | undefined
    let rounds = 0
    const loop = async (): Promise<void> => {
      try {
        await load()
        // 快照读到了但接入表里没有自己：hostd 重启过（新进程没有这个壳），重新接入。
        const current = stateRef.current
        if (alive && current !== undefined && !current.attached.includes(holderId)) {
          setAttachNonce((value) => value + 1)
        }
      } catch (error) {
        if (alive) setStateError(capabilityErrorText(error))
      }
      // 重新发现 hostd：在线时拿 pid/地址，离线时把原文记下来，界面不假装在线。
      rounds += 1
      if (alive && rounds % 5 === 0) {
        try {
          const info = await readHostdInfo()
          if (!alive) return
          setHostd(info)
          setHostdError(undefined)
        } catch (error) {
          if (!alive) return
          setHostdError(capabilityErrorText(error))
        }
      }
      if (alive) timer = window.setTimeout(() => void loop(), 2000)
    }
    void loop()
    return () => {
      alive = false
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [load, nonce, holderId])

  // 接入后定时心跳：宿主 45 秒静默会收敛壳；心跳失败说明壳已经不在接入表里，
  // 重新接入（hostd 重启/标签页被挂起后都会走到这里）。
  useEffect(() => {
    let alive = true
    let timer: number | undefined
    const tick = async (): Promise<void> => {
      try {
        await sendHolderHeartbeat(holderId)
        if (alive) setHeartbeatError(undefined)
      } catch (error) {
        if (!alive) return
        setHeartbeatError(capabilityErrorText(error))
        setAttachNonce((value) => value + 1)
      }
      if (alive) timer = window.setTimeout(() => void tick(), 15_000)
    }
    timer = window.setTimeout(() => void tick(), 15_000)
    return () => {
      alive = false
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [holderId, attachNonce])

  // 能力事件流：只当“有变化”的信号，收到就刷新快照；断线由 EventSource 自己重连，
  // 但宿主离线时 Web 壳会回 503，EventSource 遇到非 200 会直接 CLOSED（不再重试），
  // 所以这里在 CLOSED 时手动再连，断线期间顺手重新发现一次 hostd。
  useEffect(() => {
    let closed = false
    let source: EventSource | undefined
    let debounce: number | undefined
    let retry: number | undefined
    const scheduleRefresh = (): void => {
      if (closed || debounce !== undefined) return
      debounce = window.setTimeout(() => {
        debounce = undefined
        refresh()
      }, 150)
    }
    const connect = (): void => {
      if (closed) return
      setStream('connecting')
      const current = new EventSource(CAPABILITY_EVENTS_PATH)
      source = current
      current.addEventListener('open', () => {
        if (!closed) setStream('live')
      })
      current.addEventListener('hello', scheduleRefresh)
      current.addEventListener('message', scheduleRefresh)
      current.addEventListener('error', () => {
        if (closed) return
        setStream('connecting')
        scheduleRefresh()
        void readHostdInfo().then(
          (info) => {
            if (!closed) {
              setHostd(info)
              setHostdError(undefined)
            }
          },
          (error: unknown) => {
            if (!closed) setHostdError(capabilityErrorText(error))
          },
        )
        if (current.readyState === EventSource.CLOSED && retry === undefined) {
          retry = window.setTimeout(() => {
            retry = undefined
            current.close()
            connect()
          }, 2000)
        }
      })
    }
    connect()
    return () => {
      closed = true
      if (debounce !== undefined) window.clearTimeout(debounce)
      if (retry !== undefined) window.clearTimeout(retry)
      source?.close()
    }
  }, [refresh])

  const readNow = useCallback(async (): Promise<{ state: CapabilityState; session: string | undefined }> => {
    let session: string | undefined
    try {
      session = await readHostSessionId()
    } catch (error) {
      if (!disposed.current) setHostSessionError(capabilityErrorText(error))
    }
    const next = await readCapabilityState(undefined, session)
    if (!disposed.current) {
      setState(next)
      setStateError(undefined)
      setClockOffset(next.serverTime - Date.now())
      if (session !== undefined) {
        setHostSessionId(session)
        setHostSessionError(undefined)
      }
    }
    return { state: next, session }
  }, [])
  const retryAttach = useCallback(() => setAttachNonce((value) => value + 1), [])
  const bump = (): void => setRevision((value) => value + 1)
  /** 激活所属的 record：conversation 用激活目标，其它范围用宿主当前 record。 */
  const recordIdOfActivation = useCallback((activationId: string): string | undefined => {
    const record = [
      ...(stateRef.current?.active ?? []),
      ...(stateRef.current?.previews ?? []),
    ].find((entry) => entry.id === activationId)
    if (record?.scope === 'conversation') return record.target
    return hostSessionId
  }, [hostSessionId])
  const dismissTrialAction = useCallback((activationId: string) => {
    setTrialActions((previous) => {
      if (previous[activationId] === undefined) return previous
      const next = { ...previous }
      delete next[activationId]
      return next
    })
  }, [])

  const preview = useCallback(async (capabilityId: string): Promise<ActivationRecord> => {
    // 目标必须是宿主此刻的会话；轮询里的值可能慢一拍。
    const session = await readHostSessionId()
    if (disposed.current) throw new Error('页面已经离开，试用请求没有发出。')
    setHostSessionId(session)
    setHostSessionError(undefined)
    const record = await startCapabilityPreview({
      capabilityId,
      holderId,
      scope: 'conversation',
      target: session,
      createdBy: 'user',
    })
    bump()
    await load().catch((error: unknown) => {
      if (!disposed.current) setStateError(capabilityErrorText(error))
    })
    return record
  }, [holderId, load])

  const keep = useCallback(async (activationId: string): Promise<ActivationRecord> => {
    // 保留是用户手势：先向宿主取一次性 token（绑定 record + 激活），keep 只带 token。
    const recordId = recordIdOfActivation(activationId)
    if (recordId === undefined) throw new Error('宿主没有报告这条激活所属的 record，不能签发保留手势。')
    const gesture = await issueCapabilityGesture({ kind: 'keep', recordId, activationId })
    const record = await keepCapabilityActivation(activationId, gesture.token)
    bump()
    await load().catch((error: unknown) => {
      if (!disposed.current) setStateError(capabilityErrorText(error))
    })
    return record
  }, [load, recordIdOfActivation])

  const cancel = useCallback(async (activationId: string, reason: string): Promise<ActivationRecord> => {
    const record = await cancelCapabilityActivation(activationId, reason)
    dismissTrialAction(activationId)
    bump()
    await load().catch((error: unknown) => {
      if (!disposed.current) setStateError(capabilityErrorText(error))
    })
    return record
  }, [load, dismissTrialAction])

  const invoke = useCallback(async (
    activationId: string,
    actionId: string,
    args: Record<string, unknown>,
  ): Promise<ActionReceipt> => {
    const receipt = await invokeCapabilityAction(activationId, actionId, args)
    const catalog = stateRef.current?.catalog
    const action = catalog?.flatMap((capability) => capability.actions).find((entry) => entry.id === actionId)
    const record = [
      ...(stateRef.current?.active ?? []),
      ...(stateRef.current?.previews ?? []),
    ].find((entry) => entry.id === activationId)
    if (receipt.status === 'confirmation_required' && receipt.confirmation !== undefined) {
      // 宿主说了算：壳只把凭据与签发时的事实记下来，交给确认行。
      setConfirmation({
        token: receipt.confirmation.token,
        activationId,
        capabilityId: record?.capabilityId ?? '',
        actionId,
        actionTitle: action?.title ?? actionId,
        args,
        message: receipt.confirmation.message,
        expiresAt: receipt.confirmation.expiresAt,
        effects: action?.effects ?? [],
        ...(record === undefined ? {} : { scope: record.scope, target: record.target }),
        recordId: recordIdOfActivation(activationId),
      })
    } else if (receipt.status === 'done') {
      // 只有确认通道能清掉待确认项；别的动作执行完不能顺手把它丢掉。
      if (record?.status === 'preview' && action?.effects.includes('write-state') === true) {
        setTrialActions((previous) => ({
          ...previous,
          [activationId]: { activationId, actionId, args, label: action.title },
        }))
      }
      if (action?.effects.includes('write-state') === true) bump()
    }
    await load().catch((error: unknown) => {
      if (!disposed.current) setStateError(capabilityErrorText(error))
    })
    return receipt
  }, [load, recordIdOfActivation])

  const confirm = useCallback(async (): Promise<ActionReceipt> => {
    const pending = confirmation
    if (pending === undefined) throw new Error('没有待确认的动作。')
    // 确认是用户手势：先取一次性 token（绑定 record/激活/动作/参数哈希），
    // 再拿它去 /confirm；prompt token 不直接当确认凭据用。
    const recordId = pending.recordId ?? hostSessionId
    if (recordId === undefined) throw new Error('宿主没有报告当前 record，不能签发确认手势。')
    const gesture = await issueCapabilityGesture({
      kind: 'confirm',
      recordId,
      activationId: pending.activationId,
      actionId: pending.actionId,
      promptToken: pending.token,
      args: pending.args,
    })
    const receipt = await confirmCapabilityAction(gesture.token, pending.activationId)
    setConfirmation(undefined)
    if (receipt.status === 'done') bump()
    await load().catch((error: unknown) => {
      if (!disposed.current) setStateError(capabilityErrorText(error))
    })
    return receipt
  }, [confirmation, hostSessionId, load])

  const cancelConfirmation = useCallback(() => {
    // 取消只是放弃这张票：不发执行请求，token 由宿主自己过期。
    setConfirmation(undefined)
  }, [])

  const resolve = useCallback(async (message: string, context?: string): Promise<CapabilityIntent> => {
    return await resolveCapabilityIntent(message, context)
  }, [])

  const facts = useMemo<CapabilityHostFacts>(() => ({
    holderId,
    ...(state === undefined ? {} : { state }),
    ...(stateError === undefined ? {} : { stateError }),
    ...(attachError === undefined ? {} : { attachError }),
    reclaimed,
    ...(hostSessionId === undefined ? {} : { hostSessionId }),
    ...(hostSessionError === undefined ? {} : { hostSessionError }),
    ...(hostd === undefined ? {} : { hostd }),
    ...(hostdError === undefined ? {} : { hostdError }),
    ...(heartbeatError === undefined ? {} : { heartbeatError }),
    stream,
    clockOffset,
    revision,
    trialActions,
    dismissTrialAction,
    ...(confirmation === undefined ? {} : { confirmation }),
    confirm,
    cancelConfirmation,
    refresh,
    readNow,
    retryAttach,
    preview,
    keep,
    cancel,
    invoke,
    resolve,
  }), [
    holderId,
    state,
    stateError,
    attachError,
    reclaimed,
    hostSessionId,
    hostSessionError,
    hostd,
    hostdError,
    heartbeatError,
    stream,
    clockOffset,
    revision,
    trialActions,
    dismissTrialAction,
    confirmation,
    confirm,
    cancelConfirmation,
    refresh,
    readNow,
    retryAttach,
    preview,
    keep,
    cancel,
    invoke,
    resolve,
  ])

  return <CapabilityHostContext.Provider value={facts}>{children}</CapabilityHostContext.Provider>
}

/**
 * 一条激活在这个壳里能不能操作：只有本壳持有、且目标就是当前对话的试用能操作。
 * @param record - 激活记录。
 * @param host - 宿主事实。
 * @returns 不能操作时的原因；能操作时 undefined。
 */
export function activationBlockerOf(record: ActivationRecord, host: CapabilityHostFacts): string | undefined {
  if (record.status !== 'preview') return '这条记录不是试用，没有可操作的租约。'
  if (record.holderId !== host.holderId) {
    return `这条试用由另一个壳持有（${record.holderId ?? '未知'}），这里不能替它操作。`
  }
  if (host.hostSessionId === undefined) return '宿主没有报告当前对话，不能判断这条试用属于哪个对话。'
  if (record.scope === 'conversation' && record.target !== host.hostSessionId) {
    return `这条试用属于对话 ${record.target}，当前对话是 ${host.hostSessionId}。`
  }
  return undefined
}

/**
 * 在快照里找当前对话能直接执行动作的激活：先当前对话的 active，再 home/application
 * 的 active，最后本壳在当前对话里的 preview。
 *
 * @param state - 宿主快照；未读到时 undefined。
 * @param holderId - 本壳标识。
 * @param session - 宿主当前会话 id。
 * @param capabilityId - 能力 id。
 * @returns 激活记录；没有时 undefined。
 */
export function activationIn(
  state: CapabilityState | undefined,
  holderId: string,
  session: string | undefined,
  capabilityId: string,
): ActivationRecord | undefined {
  if (state === undefined) return undefined
  const inConversation = state.active.find((record) => (
    record.capabilityId === capabilityId
    && record.scope === 'conversation'
    && session !== undefined
    && record.target === session
  ))
  if (inConversation !== undefined) return inConversation
  const elsewhere = state.active.find((record) => (
    record.capabilityId === capabilityId && record.scope !== 'conversation'
  ))
  if (elsewhere !== undefined) return elsewhere
  return state.previews.find((record) => (
    record.capabilityId === capabilityId
    && record.holderId === holderId
    && session !== undefined
    && record.target === session
  ))
}

/** 结算结果在界面上的标签。 */
export const SETTLEMENT_LABEL: Record<SettlementRow['outcome'], string> = {
  kept: '留下',
  cancelled: '取消',
  expired: '到期',
  detached: '壳离开',
  replaced: '被替换',
  retired: '已收回',
}

/** 结束原因的短说明；host 写的原因原样出现时不再补话。 */
export const SETTLEMENT_TONE: Record<SettlementRow['outcome'], 'success' | 'neutral' | 'warning' | 'danger'> = {
  kept: 'success',
  cancelled: 'neutral',
  expired: 'warning',
  detached: 'neutral',
  replaced: 'neutral',
  retired: 'neutral',
}
