import { useEffect, useState } from 'react'
import { readMode, request } from '@new-harness/client-ui-core/harness-runtime'
import type { ModeContract, ModeOrganization } from '@new-harness/client-ui-core/types'
import { useUIStore } from '@new-harness/client-ui-core/store'

/** 服务端默认模式；`draftMode` 为空时用它取契约做投影。 */
const DEFAULT_MODE_ID = 'react'

/** 已读到的模式契约缓存：切换会话/模式时不重复请求。 */
const contracts = new Map<string, ModeContract>()
/** 在飞的契约请求；同 id 并发复用。 */
const inflight = new Map<string, Promise<ModeContract>>()

/**
 * 一个模式里是否存在工具循环阶段（single 不算，sequence 取各阶段）。
 * @param organization - 模式的组织方式。
 * @returns 存在工具循环阶段时为 true。
 */
export function hasToolLoop(organization: ModeOrganization): boolean {
  if (organization.kind === 'sequence') {
    return organization.phases.some((phase) => phase.organization.kind === 'tool-loop')
  }
  return organization.kind === 'tool-loop'
}

/**
 * 把组织方式读成界面阶段；非顺序组织没有阶段。
 * @param organization - 模式的组织方式。
 * @returns 阶段列表与每阶段是否带工具面。
 */
export function phasesOf(organization: ModeOrganization): { id: string; tools: boolean }[] {
  if (organization.kind !== 'sequence') return []
  return organization.phases.map((phase) => ({
    id: phase.id,
    tools: phase.organization.kind === 'tool-loop',
  }))
}

/**
 * 读一个模式的契约；同 id 结果缓存在模块里，失败不写缓存。
 * @param id - 模式 id。
 * @returns 模式契约。
 */
async function fetchContract(id: string): Promise<ModeContract> {
  const cached = contracts.get(id)
  if (cached !== undefined) return cached
  let pending = inflight.get(id)
  if (pending === undefined) {
    pending = readMode(id).then((detail) => {
      contracts.set(id, detail)
      inflight.delete(id)
      return detail
    }, (error: unknown) => {
      inflight.delete(id)
      throw error
    })
    inflight.set(id, pending)
  }
  return pending
}

/** 读取一个模式契约的界面状态。 */
export interface ModeState {
  /** 正在读取/已读到的模式 id；没有可读目标时为 undefined。 */
  readonly modeId?: string
  /** 读到的契约。 */
  readonly contract?: ModeContract
  /** 是否仍在读。 */
  readonly loading: boolean
  /** 读取失败的服务端原文。 */
  readonly error?: string
}

/**
 * 按 id 读模式契约；id 为 undefined 时不发请求。
 * @param modeId - 模式 id。
 * @returns 契约、加载与错误状态。
 */
export function useModeContract(modeId: string | undefined): ModeState {
  const [state, setState] = useState<ModeState>(() => ({
    ...(modeId === undefined ? {} : { modeId }),
    ...(modeId === undefined ? {} : contracts.has(modeId) ? { contract: contracts.get(modeId) } : {}),
    loading: modeId !== undefined && !contracts.has(modeId),
  }))

  useEffect(() => {
    if (modeId === undefined) {
      setState({ loading: false })
      return
    }
    const cached = contracts.get(modeId)
    if (cached !== undefined) {
      setState({ modeId, contract: cached, loading: false })
      return
    }
    let alive = true
    setState({ modeId, loading: true })
    void fetchContract(modeId).then(
      (contract) => {
        if (!alive) return
        setState({ modeId, contract, loading: false })
      },
      (error: unknown) => {
        if (!alive) return
        setState({ modeId, loading: false, error: error instanceof Error ? error.message : String(error) })
      },
    )
    return () => {
      alive = false
    }
  }, [modeId])

  return state
}

/** 宿主 profile 的挂载行；用于判断计划能力是否真的挂载。 */
interface HostRowsState {
  readonly rows?: readonly string[]
  readonly error?: string
}

let hostRows: readonly string[] | undefined
let hostRowsError: string | undefined
let hostRowsPromise: Promise<void> | undefined

/**
 * 读一次 `/api/profile` 的挂载行（进程内缓存）。
 * @returns 行 id 与读取失败原因。
 */
function loadHostRows(): Promise<void> {
  if (hostRows !== undefined || hostRowsError !== undefined) return Promise.resolve()
  if (hostRowsPromise === undefined) {
    hostRowsPromise = request<{ rows?: unknown }>('/profile').then(
      (payload) => {
        if (Array.isArray(payload.rows)) {
          hostRows = payload.rows.filter((row): row is string => typeof row === 'string')
        } else {
          hostRowsError = '/api/profile 没有返回 rows。'
        }
      },
      (error: unknown) => {
        hostRowsError = error instanceof Error ? error.message : String(error)
      },
    ).finally(() => {
      hostRowsPromise = undefined
    })
  }
  return hostRowsPromise
}

/** 读宿主是否挂了计划行；计划切换只在 planning 行存在且模式有工具循环时可用。 */
export function useHostRows(): HostRowsState {
  const [state, setState] = useState<HostRowsState>(() => ({
    ...(hostRows === undefined ? {} : { rows: hostRows }),
    ...(hostRowsError === undefined ? {} : { error: hostRowsError }),
  }))

  useEffect(() => {
    if (hostRows !== undefined || hostRowsError !== undefined) return
    let alive = true
    void loadHostRows().then(() => {
      if (!alive) return
      setState({
        ...(hostRows === undefined ? {} : { rows: hostRows }),
        ...(hostRowsError === undefined ? {} : { error: hostRowsError }),
      })
    })
    return () => {
      alive = false
    }
  }, [])

  return state
}

/** 当前会话的模式投影：有效模式、契约、工具面与阶段。 */
export interface StudioMode extends ModeState {
  /** 是否有工具循环阶段（决定工具活动、审批、计划、任务入口是否可召唤）。 */
  readonly tools: boolean
  /** 计划切换是否可用：模式有工具循环且宿主挂了 `planning` 行。 */
  readonly plan: boolean
  /** 顺序组织的阶段；非 sequence 为空。 */
  readonly phases: readonly { id: string; tools: boolean }[]
  /** 展示名。 */
  readonly label: string
  /** 是否处于首条消息之前的草稿状态。 */
  readonly draft: boolean
}

/**
 * 当前界面的模式投影。
 *
 * 事实来源只有服务端：会话头带 mode id，契约按 id 走 `/api/modes/:id`；草稿态
 * 用草稿里的 mode，没选时按宿主缺省 `react` 投影（不伪造契约，读不到就报错）。
 * @returns 模式投影。
 */
export function useStudioMode(): StudioMode {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const draftMode = useUIStore((state) => state.draftMode)
  const session = sessions.find((entry) => entry.id === activeSessionId)
  const draft = session === undefined
  const modeId = draft ? (draftMode === '' ? DEFAULT_MODE_ID : draftMode) : session.mode
  const state = useModeContract(modeId)
  const rows = useHostRows()
  const tools = state.contract !== undefined && hasToolLoop(state.contract.organization)
  const plan = tools && (rows.rows?.includes('planning') ?? false)

  return {
    ...state,
    tools,
    plan,
    phases: state.contract === undefined ? [] : phasesOf(state.contract.organization),
    label: state.contract?.id ?? (state.loading ? '读取模式…' : (modeId ?? '未记录')),
    draft,
  }
}
