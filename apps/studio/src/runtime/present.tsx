import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  Suspense,
  type ReactNode,
} from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import {
  listHarnessJobs,
  listSubagents,
  listTasks,
} from '@new-harness/client-ui-core/harness-runtime'
import type { ChatItem, ChatPresentItem, PresentBlock } from '@new-harness/client-ui-core/types'
import { ErrorBoundary } from '../ui/ErrorBoundary'
import { Icon } from '../ui/icons'
import { errorText } from '../surfaces/content/shared'
import { useSurfaces } from './surfaces'

/**
 * 观察任务类状态多久看一次结束。
 *
 * 任务表面自己就按 2 秒刷新；这里用同一个节奏问一次「这件事还在不在」，在就
 * 继续显示，不在就收掉。它不是「多久后自动收起」的定时器：收掉的依据是状态
 * 真的结束了，时间只是观察的间隔。
 */
const STATE_OBSERVE_MS = 2_000

/** 一次 present 的块在界面上的打开状态。 */
interface PresentUiState {
  /** 用户关掉的块，键是 `<present item id>\n<state>`；只活在这次页面里。 */
  readonly closedBlocks: ReadonlySet<string>
  /** 用户关掉的聚焦块。 */
  readonly dismissedFocus: ReadonlySet<string>
  /** 用户关掉的环境块。 */
  readonly dismissedAmbient: ReadonlySet<string>
  /** 用户钉住的聚焦块：后来的 present 不替换它。 */
  readonly pinned: ReadonlySet<string>
  /** 任务类状态读不到时的原因，按状态 id；读不到不当成结束。 */
  readonly probeErrors: ReadonlyMap<string, string>
}

/** present 投影对界面的接线。 */
export interface PresentApi extends PresentUiState {
  /**
   * 一个块是否已经被关掉。
   * @param itemId - present 记录行 id。
   * @param state - 状态 id。
   * @returns 关掉时为 true。
   */
  isClosed(itemId: string, state: string): boolean
  /** 关掉一个块：当场移除，不写记录、不记忆。 */
  closeBlock(itemId: string, state: string): void
  /** 关掉整屏接管的那个 present。 */
  dismissFocus(itemId: string): void
  /** 关掉边上的那一行。 */
  dismissAmbient(itemId: string): void
  /** 钉住/取消钉住一个聚焦 present。 */
  togglePin(itemId: string): void
}

const PresentContext = createContext<PresentApi | undefined>(undefined)

/**
 * 读 present 投影的接线；必须在 `PresentProvider` 内使用。
 * @returns 块的开合、钉住与观察错误。
 */
export function usePresent(): PresentApi {
  const api = useContext(PresentContext)
  if (api === undefined) throw new Error('usePresent() 必须在 PresentProvider 内使用')
  return api
}

/**
 * 判断一个块要不要跟随状态结束。
 *
 * 呈现时就是空的块不跟随：空态本身就是要看的东西，它一直留到用户关掉或被后来
 * 的 present 替换。呈现时有内容的块才在状态结束（任务清空、子代理跑完）时收。
 * @param block - present 里的块。
 * @returns 需要观察状态结束时为 true。
 */
function followsStateEnd(block: PresentBlock): boolean {
  return block.lifetime === 'task' && block.hadContent
}

/**
 * 问一次任务类状态还在不在。
 *
 * 只认壳能观察的两种：任务与作业、子代理。其它状态声明了 task 寿命而壳不知道怎么
 * 观察时抛错——那说明状态与壳对不上，不能默默当成一直存在。
 * @param state - 状态 id。
 * @param sessionId - 当前会话 id；省略时用宿主当前会话。
 * @returns 状态已经结束（没有内容）时为 true。
 */
async function taskStateEnded(state: string, sessionId: string | undefined): Promise<boolean> {
  if (state === 'tasks') {
    const [jobs, tasks] = await Promise.all([listHarnessJobs(sessionId), listTasks(undefined, sessionId)])
    return jobs.length === 0 && tasks.tasks.length === 0
  }
  if (state === 'subagents') {
    return (await listSubagents()).length === 0
  }
  throw new Error(`壳不知道「${state}」什么时候结束`)
}

/**
 * present 投影：把会话里的 present 记录翻译成界面上的开合与观察。
 *
 * 记录行本身永远在（那是留痕）；这里只管块：用户关掉的、钉住的、状态结束的。
 * 关闭状态只活在当前页面：刷新后块重新出现，记录行始终在。
 * @param props - 子节点。
 * @returns 提供 present 接线的上下文。
 */
export function PresentProvider({ children }: { children: ReactNode }) {
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const items = useUIStore((state) => state.sessions.find((entry) => entry.id === state.activeSessionId)?.messages)
  const [closedBlocks, setClosedBlocks] = useState<ReadonlySet<string>>(new Set())
  const [dismissedFocus, setDismissedFocus] = useState<ReadonlySet<string>>(new Set())
  const [dismissedAmbient, setDismissedAmbient] = useState<ReadonlySet<string>>(new Set())
  const [pinned, setPinned] = useState<ReadonlySet<string>>(new Set())
  const [probeErrors, setProbeErrors] = useState<ReadonlyMap<string, string>>(new Map())

  const messageList = useMemo<readonly ChatItem[]>(() => items ?? [], [items])
  const taskStates = useMemo(() => {
    const states = new Set<string>()
    for (const item of messageList) {
      if (item.kind !== 'present') continue
      for (const block of item.present.blocks) {
        if (followsStateEnd(block)) states.add(block.state)
      }
    }
    return [...states]
  }, [messageList])

  // 状态结束即收：只在有任务类块挂着时观察；读取失败如实留在错误表里，不当成结束。
  useEffect(() => {
    if (taskStates.length === 0) return
    let cancelled = false
    const observe = async (): Promise<void> => {
      for (const state of taskStates) {
        try {
          const ended = await taskStateEnded(state, activeSessionId === '' ? undefined : activeSessionId)
          if (cancelled) return
          setProbeErrors((current) => {
            if (!current.has(state)) return current
            const next = new Map(current)
            next.delete(state)
            return next
          })
          if (!ended) continue
          // 状态结束：收掉这个状态的全部块。记录行不动。
          setClosedBlocks((current) => {
            const next = new Set(current)
            for (const item of messageList) {
              if (item.kind === 'present' && item.present.blocks.some((block) => block.state === state)) {
                next.add(`${item.id}\n${state}`)
              }
            }
            return next
          })
        } catch (error) {
          if (cancelled) return
          const message = errorText(error)
          setProbeErrors((current) => {
            if (current.get(state) === message) return current
            const next = new Map(current)
            next.set(state, message)
            return next
          })
        }
      }
    }
    void observe()
    const timer = window.setInterval(() => {
      void observe()
    }, STATE_OBSERVE_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [taskStates, activeSessionId, messageList])

  const isClosed = useCallback(
    (itemId: string, state: string) => closedBlocks.has(`${itemId}\n${state}`),
    [closedBlocks],
  )

  const closeBlock = useCallback((itemId: string, state: string) => {
    setClosedBlocks((current) => new Set(current).add(`${itemId}\n${state}`))
  }, [])

  const dismissFocus = useCallback((itemId: string) => {
    setDismissedFocus((current) => new Set(current).add(itemId))
  }, [])

  const dismissAmbient = useCallback((itemId: string) => {
    setDismissedAmbient((current) => new Set(current).add(itemId))
  }, [])

  const togglePin = useCallback((itemId: string) => {
    setPinned((current) => {
      const next = new Set(current)
      if (next.has(itemId)) next.delete(itemId)
      else next.add(itemId)
      return next
    })
  }, [])

  const api = useMemo<PresentApi>(() => ({
    closedBlocks,
    dismissedFocus,
    dismissedAmbient,
    pinned,
    probeErrors,
    isClosed,
    closeBlock,
    dismissFocus,
    dismissAmbient,
    togglePin,
  }), [closedBlocks, dismissedFocus, dismissedAmbient, pinned, probeErrors, isClosed, closeBlock, dismissFocus, dismissAmbient, togglePin])

  return <PresentContext.Provider value={api}>{children}</PresentContext.Provider>
}

/**
 * 从会话消息里取全部 present 记录行。
 * @param items - 会话消息。
 * @returns present 记录行，按出现顺序。
 */
export function presentItemsOf(items: readonly ChatItem[]): ChatPresentItem[] {
  return items.filter((item): item is ChatPresentItem => item.kind === 'present')
}

/** 当前该显示的聚焦 present：钉住的优先，否则最新的一条；被关掉就没有。 */
export function focusedPresentOf(
  items: readonly ChatItem[],
  ui: Pick<PresentUiState, 'dismissedFocus' | 'pinned'>,
): ChatPresentItem | undefined {
  const focused = presentItemsOf(items).filter((item) => item.present.form === 'focused')
  const pinned = [...focused].reverse().find((item) => ui.pinned.has(item.id))
  const candidate = pinned ?? focused[focused.length - 1]
  if (candidate === undefined) return undefined
  return ui.dismissedFocus.has(candidate.id) ? undefined : candidate
}

/** 当前该显示的环境 present：最新的一条；被关掉就没有。 */
export function ambientPresentOf(
  items: readonly ChatItem[],
  ui: Pick<PresentUiState, 'dismissedAmbient'>,
): ChatPresentItem | undefined {
  const ambient = presentItemsOf(items).filter((item) => item.present.form === 'ambient')
  const candidate = ambient[ambient.length - 1]
  if (candidate === undefined) return undefined
  return ui.dismissedAmbient.has(candidate.id) ? undefined : candidate
}

/** 一块状态在壳里的画法：按状态 id 取表面组件。 */
export interface PresentSurfaceProps {
  /** 状态 id，同时也是表面 id。 */
  readonly state: string
  /** 渲染参数。 */
  readonly params: Readonly<Record<string, unknown>>
  /** 形态，决定外壳的密度。 */
  readonly variant: 'inline' | 'focused'
  /** 关掉这一块。 */
  readonly onClose: () => void
}

/**
 * 一块 present：取壳里对应的表面组件画出来；壳里没有这个状态时给一行明确说明。
 *
 * 「有落点」就在这一层判：宿主说状态存在、形态可用，壳还得画得出。画不出不是
 * 静默跳过，而是一行说得清的失败。
 * @param props - 状态、参数、形态与关闭动作。
 * @returns 块，或壳不支持的那一行。
 */
export function PresentSurface({ state, params, variant, onClose }: PresentSurfaceProps) {
  const surfaces = useSurfaces()
  const def = surfaces.defs.find((candidate) => candidate.id === state)
  if (def === undefined) {
    return (
      <div className="present-unsupported" role="status">
        此壳不支持「{state}」：没有画它的组件。
      </div>
    )
  }
  const Body = def.component
  return (
    <section className={`present-block ${variant}`} data-state={state} aria-label={def.title}>
      <header className="present-block-head">
        {def.icon === undefined ? null : (
          <span className="present-block-icon">
            <Icon name={def.icon} size={15} />
          </span>
        )}
        <h3 className="present-block-title">{def.title}</h3>
        <button type="button" className="icon-button present-block-close" onClick={onClose} aria-label={`收起${def.title}`}>
          <Icon name="close" size={14} />
        </button>
      </header>
      <div className="present-block-body">
        <ErrorBoundary>
          <Suspense fallback={<div className="present-block-loading" role="status">载入中…</div>}>
            <Body close={onClose} params={{ ...params }} />
          </Suspense>
        </ErrorBoundary>
      </div>
    </section>
  )
}

/**
 * 聚焦与环境形态的出口：整屏接管那件事，或只在边上留一行。
 *
 * 聚焦块接管时对话收成一条可召回的线：点「回到对话」就回来。被用户钉住的聚焦
 * 块不被后来的 present 替换。壳画不出的状态不上屏，失败由留痕行说明。
 * @returns 整屏块、边上那一行；都没有时为 null。
 */
export function PresentHost() {
  const items = useUIStore((state) => state.sessions.find((entry) => entry.id === state.activeSessionId)?.messages)
  const ui = usePresent()
  const surfaces = useSurfaces()
  const messages = useMemo<readonly ChatItem[]>(() => items ?? [], [items])
  const focused = focusedPresentOf(messages, ui)
  const ambient = ambientPresentOf(messages, ui)
  const supportedOf = (item: ChatPresentItem): PresentBlock[] =>
    item.present.blocks.filter((block) => surfaces.defs.some((def) => def.id === block.state))

  const focusBlocks = focused === undefined
    ? []
    : supportedOf(focused).filter((block) => !ui.isClosed(focused.id, block.state))
  const ambientBlocks = ambient === undefined
    ? []
    : supportedOf(ambient).filter((block) => !ui.isClosed(ambient.id, block.state))

  return (
    <>
      {ambientBlocks.length === 0 ? null : (
        <div className="present-ambient-strip" role="status" aria-label="环境状态">
          {ambientBlocks.map((block) => (
            <span className="present-ambient-item" key={block.state}>
              <span className="present-ambient-dot" aria-hidden="true" />
              {block.text}
            </span>
          ))}
          <button
            type="button"
            className="icon-button present-ambient-close"
            aria-label="收起环境状态"
            onClick={() => ui.dismissAmbient(ambient!.id)}
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      )}
      {focused === undefined || focusBlocks.length === 0 ? null : (
        <section className="present-focus" role="dialog" aria-modal="true" aria-label="聚焦状态">
          <div className="present-focus-bar">
            <button type="button" className="present-focus-recall" onClick={() => ui.dismissFocus(focused.id)}>
              <Icon name="sessions" size={15} />
              回到对话
            </button>
            <span className="present-focus-reason">{focused.present.reason}</span>
            <button
              type="button"
              className="icon-button present-focus-pin"
              data-active={ui.pinned.has(focused.id) ? 'true' : undefined}
              aria-pressed={ui.pinned.has(focused.id)}
              aria-label={ui.pinned.has(focused.id) ? '取消钉住' : '钉住这块'}
              onClick={() => ui.togglePin(focused.id)}
            >
              <Icon name="pin" size={15} />
            </button>
            <button
              type="button"
              className="icon-button present-focus-close"
              aria-label="关闭聚焦状态"
              onClick={() => ui.dismissFocus(focused.id)}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
          <div className="present-focus-body">
            {focusBlocks.map((block) => (
              <PresentSurface
                key={`${focused.id}:${block.state}`}
                state={block.state}
                params={block.params}
                variant="focused"
                onClose={() => ui.closeBlock(focused.id, block.state)}
              />
            ))}
          </div>
        </section>
      )}
    </>
  )
}



