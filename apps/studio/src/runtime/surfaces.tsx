import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react'
import type { IconName } from '../ui/icons'
import { SurfaceFrame } from '../surfaces/frame'

/** 表面形态：右侧面板、居中纸页、铺满画布的舞台、命令中心、轻量悬浮小窗。 */
export type SurfaceKind = 'panel' | 'sheet' | 'stage' | 'command' | 'popover'

/** 表面内容组件拿到的绑定。 */
export interface SurfaceRenderProps {
  /** 关闭当前表面。 */
  close: () => void
  /** 召唤时传入的参数（例如文件路径）。 */
  params: Readonly<Record<string, unknown>>
}

/** 一个可召唤表面的定义。 */
export interface SurfaceDef {
  /** 全局唯一 id；命令中心与快捷键用 id 打开。 */
  id: string
  /** 标题；面板/纸页头与命令中心列表用它。 */
  title: string
  /** 形态。 */
  kind: SurfaceKind
  /** 命令中心里的分组名。 */
  group?: string
  /** 列表里的图标。 */
  icon?: IconName
  /** 额外搜索关键词。 */
  keywords?: readonly string[]
  /**
   * 表面根节点内接收初始焦点的元素选择器；不给时焦点落在根节点。
   *
   * 只在表面被要求聚焦（`SurfaceOpenOptions.focus` 为 true）时用一次。
   */
  initialFocus?: string
  /** 不在命令中心列出；只能由代码/路由打开（例如破坏性操作的确认页）。 */
  hidden?: boolean
  /**
   * 常驻入口标记：有值时宿主在会话条上渲染一个 chip，点击打开这个表面。
   *
   * 只是「怎么把这个表面放到用户眼前」的呈现信息，不含任何能力语义——插件
   * 声明了才出现，删掉插件就消失。label 取插件给的标题，宿主不写死具体名字。
   */
  dock?: { readonly label: string; readonly icon?: IconName }
  /** 表面内容。 */
  component: ComponentType<SurfaceRenderProps>
}

/**
 * 打开中的表面：只记 id 与参数，定义每次渲染从当前注册表取，插件热替换后
 * 立即生效。`closing` 保留到退场动画结束。
 */
interface SurfaceEntry {
  id: string
  params: Record<string, unknown>
  /** 打开时是否把键盘焦点移进表面。 */
  focus: boolean
  /** 召唤这一表面的元素；关闭后把焦点还给它，自动投影打开的面板没有。 */
  trigger: HTMLElement | null
  closing: boolean
}

/** 召唤一个表面时的交互选项。 */
export interface SurfaceOpenOptions {
  /**
   * 是否把键盘焦点移进表面；默认 true。
   *
   * 运行投影自动打开或更新面板时传 false：对话不中断，用户正在输入时不抢焦点。
   */
  focus?: boolean
}

/** dock 里的一个面板：`useSurfaces()` 的 `panels` 与投影输入用它。 */
export interface SurfacePanel {
  readonly id: string
  readonly params: Readonly<Record<string, unknown>>
}

/** `useSurfaces()` 的返回值。 */
export interface SurfaceApi {
  /** 当前注册的全部表面。 */
  readonly defs: readonly SurfaceDef[]
  /**
   * 按 id 打开一个表面；id 不存在时只告警。
   *
   * panel 进 dock：同一 id 再打开就是更新参数并提到最后；不同 id 同时存在。
   * sheet/stage/command/popover 是独占浮层：替换当前浮层，但不动 dock 里的面板。
   */
  open(id: string, params?: Record<string, unknown>, options?: SurfaceOpenOptions): void
  /** 关闭当前表面：有浮层关浮层，没有浮层关最后打开的面板。 */
  close(): void
  /** 当前打开的表面 id：有浮层时是最上层浮层，否则是最后打开的面板。 */
  readonly activeId?: string
  /** 当前打开表面的召唤参数。 */
  readonly activeParams?: Readonly<Record<string, unknown>>
  /** dock 里打开的面板，按打开顺序排列；最后打开的在最后。 */
  readonly panels: readonly SurfacePanel[]
  /** 关掉 dock 里的一个面板；浮层不受影响。 */
  closePanel(id: string): void
}

/** 表面栈的完整状态：`SurfaceOutlet` 用它渲染 dock 与浮层。 */
interface SurfaceStack {
  readonly panels: readonly SurfaceEntry[]
  readonly overlay: SurfaceEntry | null
  readonly defs: readonly SurfaceDef[]
  closePanel(id: string): void
  closeOverlay(): void
}

/** 退场动画时长；与 frame.css 里 `is-closing` 的过渡时长一致。 */
const CLOSE_ANIMATION_MS = 180

const SurfaceContext = createContext<SurfaceApi | undefined>(undefined)
const StackContext = createContext<SurfaceStack | undefined>(undefined)

/** 读表面上下文；必须在 `SurfaceProvider` 内使用。 */
export function useSurfaces(): SurfaceApi {
  const api = useContext(SurfaceContext)
  if (api === undefined) throw new Error('useSurfaces() 必须在 SurfaceProvider 内使用')
  return api
}

/** 取一个表面的根节点；按 `data-surface-id` 找，dock 里有多个根节点时不会认错。 */
function surfaceRoot(id: string): HTMLElement | undefined {
  for (const root of document.querySelectorAll<HTMLElement>('[data-surface-root]')) {
    if (root.dataset.surfaceId === id) return root
  }
  return undefined
}

/** 取表面内可聚焦元素（按 DOM 顺序）。 */
function focusablesOf(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter((element) => element.offsetParent !== null || element === document.activeElement)
}

export interface SurfaceProviderProps {
  /** 内置表面 + 插件表面；变化时命令中心与打开动作立即跟随。 */
  readonly defs: readonly SurfaceDef[]
  readonly children: ReactNode
}

/**
 * 表面栈：dock 里的面板可以多个同时存在，sheet/stage/command/popover 是独占浮层。
 *
 * 面板按打开顺序垂直排在 dock 里，各有头、钉住与关闭，互不替换；浮层打开时
 * 不销毁 dock，关闭后回到 dock。焦点在召唤点与表面之间往返；浮层按模态处理，
 * 面板不阻断对话也不会自动抢输入焦点。
 */
export function SurfaceProvider({ defs, children }: SurfaceProviderProps) {
  const [panels, setPanels] = useState<readonly SurfaceEntry[]>([])
  const [overlay, setOverlay] = useState<SurfaceEntry | null>(null)
  const panelsRef = useRef<readonly SurfaceEntry[]>(panels)
  panelsRef.current = panels
  const overlayRef = useRef<SurfaceEntry | null>(overlay)
  overlayRef.current = overlay
  const timersRef = useRef(new Map<string, number>())
  // 打开代次：关闭动画结束后只有在期间没打开过别的表面时才把焦点还给召唤点。
  const focusGenerationRef = useRef(0)

  /** 取消某个表面的退场计时；重新打开时不会在动画结束后被移除。 */
  const cancelTimer = useCallback((id: string) => {
    const timer = timersRef.current.get(id)
    if (timer === undefined) return
    window.clearTimeout(timer)
    timersRef.current.delete(id)
  }, [])

  const scheduleRemoval = useCallback((id: string, remove: () => void) => {
    cancelTimer(id)
    const timer = window.setTimeout(() => {
      timersRef.current.delete(id)
      remove()
    }, CLOSE_ANIMATION_MS)
    timersRef.current.set(id, timer)
  }, [cancelTimer])

  const open = useCallback((id: string, params: Record<string, unknown> = {}, options?: SurfaceOpenOptions) => {
    const def = defs.find((candidate) => candidate.id === id)
    if (def === undefined) {
      console.warn(`[studio] 没有注册表面 ${id}`)
      return
    }
    cancelTimer(id)
    focusGenerationRef.current += 1
    const existing = panelsRef.current.find((panel) => panel.id === id)
    const entry: SurfaceEntry = {
      id,
      params,
      focus: options?.focus !== false,
      // 更新一个已打开的面板时保留原召唤点，关闭后焦点回到最初打开它的地方。
      trigger: existing?.trigger
        ?? (options?.focus === false || !(document.activeElement instanceof HTMLElement)
          ? null
          : document.activeElement),
      closing: false,
    }
    if (def.kind === 'panel') {
      setPanels((current) => [...current.filter((panel) => panel.id !== id), entry])
    } else {
      setOverlay(entry)
    }
  }, [defs, cancelTimer])

  const closePanel = useCallback((id: string) => {
    const entry = panelsRef.current.find((panel) => panel.id === id)
    if (entry === undefined || entry.closing) return
    const generation = focusGenerationRef.current
    setPanels((current) => current.map((panel) => (
      panel.id === id ? { ...panel, closing: true } : panel
    )))
    scheduleRemoval(id, () => {
      setPanels((current) => current.filter((panel) => panel.id !== id))
      if (focusGenerationRef.current === generation) entry.trigger?.focus?.()
    })
  }, [scheduleRemoval])

  const closeOverlay = useCallback(() => {
    const entry = overlayRef.current
    if (entry === null || entry.closing) return
    const generation = focusGenerationRef.current
    setOverlay({ ...entry, closing: true })
    scheduleRemoval(entry.id, () => {
      setOverlay((current) => (current?.id === entry.id ? null : current))
      if (focusGenerationRef.current === generation) entry.trigger?.focus?.()
    })
  }, [scheduleRemoval])

  const close = useCallback(() => {
    if (overlayRef.current !== null) {
      closeOverlay()
      return
    }
    const last = panelsRef.current[panelsRef.current.length - 1]
    if (last !== undefined) closePanel(last.id)
  }, [closeOverlay, closePanel])

  useEffect(() => () => {
    for (const timer of timersRef.current.values()) window.clearTimeout(timer)
    timersRef.current.clear()
  }, [])

  const active = overlay ?? panels[panels.length - 1]
  const api = useMemo<SurfaceApi>(() => ({
    defs,
    open,
    close,
    ...(active === undefined ? {} : { activeId: active.id, activeParams: active.params }),
    // 退场动画中的面板已经不算打开：投影据此把它从跟随里移除。
    panels: panels
      .filter((entry) => !entry.closing)
      .map((entry) => ({ id: entry.id, params: entry.params })),
    closePanel,
  }), [defs, open, close, closePanel, active, panels])

  const stack = useMemo<SurfaceStack>(() => ({
    panels,
    overlay,
    defs,
    closePanel,
    closeOverlay,
  }), [panels, overlay, defs, closePanel, closeOverlay])

  return (
    <SurfaceContext.Provider value={api}>
      <StackContext.Provider value={stack}>{children}</StackContext.Provider>
    </SurfaceContext.Provider>
  )
}

/**
 * 表面的渲染出口，由页面放在布局里：面板进右侧 dock，浮层固定在视口上。
 *
 * 焦点：浮层与手动召唤的面板把焦点移进去；浮层内 Tab 循环，Esc 先关浮层，
 * 没有浮层时关焦点所在的面板（焦点在对话里时 Esc 属于对话）。
 */
export function SurfaceOutlet() {
  const stack = useContext(StackContext)
  if (stack === undefined) throw new Error('SurfaceOutlet 必须在 SurfaceProvider 内使用')
  const { panels, overlay, defs, closePanel, closeOverlay } = stack
  const overlayDef = overlay === null ? undefined : defs.find((candidate) => candidate.id === overlay.id)
  const focusedRef = useRef<Set<string>>(new Set())

  // 定义随插件热替换消失的表面：直接关掉，而不是留下一个没有内容的空壳。
  useEffect(() => {
    if (overlay !== null && overlayDef === undefined) closeOverlay()
  }, [overlay, overlayDef, closeOverlay])

  useEffect(() => {
    const known = new Set(defs.map((def) => def.id))
    for (const panel of panels) {
      if (!known.has(panel.id)) closePanel(panel.id)
    }
  }, [panels, defs, closePanel])

  // 焦点：只有召唤时要求聚焦的表面才把焦点移进自己，且每个表面只移一次。
  // 移进哪里由定义声明：有 initialFocus 就移进那个元素，否则移进根节点。
  useEffect(() => {
    const entries = [...panels, ...(overlay === null ? [] : [overlay])]
    const live = new Set(entries.map((entry) => entry.id))
    for (const id of focusedRef.current) {
      if (!live.has(id)) focusedRef.current.delete(id)
    }
    for (const entry of entries) {
      if (!entry.focus || focusedRef.current.has(entry.id)) continue
      const root = surfaceRoot(entry.id)
      if (root === undefined) continue
      focusedRef.current.add(entry.id)
      const selector = defs.find((def) => def.id === entry.id)?.initialFocus
      if (selector === undefined) {
        root.focus()
        continue
      }
      const target = root.querySelector<HTMLElement>(selector)
      if (target === null) {
        throw new Error(`表面 ${entry.id} 的 initialFocus 选择器没命中元素：${selector}`)
      }
      target.focus()
    }
  }, [panels, overlay, defs])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (overlay !== null) {
          event.preventDefault()
          event.stopPropagation()
          closeOverlay()
          return
        }
        // 非模态面板不拦下别处的 Esc：焦点还在对话里时，Esc 属于对话。
        const active = document.activeElement
        const target = panels.find((panel) => {
          const root = surfaceRoot(panel.id)
          return root !== undefined && root.contains(active)
        })
        if (target === undefined) return
        event.preventDefault()
        event.stopPropagation()
        closePanel(target.id)
        return
      }
      if (event.key !== 'Tab' || overlay === null || overlayDef === undefined) return
      const root = surfaceRoot(overlay.id)
      if (root === undefined) return
      const list = focusablesOf(root)
      if (list.length === 0) {
        event.preventDefault()
        root.focus()
        return
      }
      const first = list[0]
      const last = list[list.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || active === root || !root.contains(active)) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || active === root || !root.contains(active)) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [overlay, overlayDef, panels, closeOverlay, closePanel])

  const dock = panels.length === 0 ? null : (
    <div className="surface-dock">
      {panels.map((entry) => {
        const def = defs.find((candidate) => candidate.id === entry.id)
        if (def === undefined) return null
        return (
          <SurfaceFrame
            key={entry.id}
            def={def}
            params={entry.params}
            closing={entry.closing}
            close={() => closePanel(entry.id)}
          />
        )
      })}
    </div>
  )

  return (
    <>
      {dock}
      {overlay === null || overlayDef === undefined ? null : (
        <SurfaceFrame
          def={overlayDef}
          params={overlay.params}
          closing={overlay.closing}
          close={closeOverlay}
        />
      )}
    </>
  )
}
