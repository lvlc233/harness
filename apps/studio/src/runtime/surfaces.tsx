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
import { SurfaceFrame, type SurfacePin } from '../surfaces/frame'

/** 表面形态：右侧面板、居中纸页、铺满画布的舞台、命令中心。 */
export type SurfaceKind = 'panel' | 'sheet' | 'stage' | 'command'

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
  /** 只在带工具面的模式里提供（例如任务、子代理）。 */
  requires?: 'tools'
  /** 不在命令中心列出；只能由代码/路由打开（例如破坏性操作的确认页）。 */
  hidden?: boolean
  /** 表面内容。 */
  component: ComponentType<SurfaceRenderProps>
}

/** 打开中的表面：只记 id 与参数，定义每次渲染从当前注册表取，插件热替换后立即生效。 */
interface SurfaceEntry {
  id: string
  params: Record<string, unknown>
  /** 打开时是否把键盘焦点移进表面。 */
  focus: boolean
}

/** 召唤一个表面时的交互选项。 */
export interface SurfaceOpenOptions {
  /**
   * 是否把键盘焦点移进表面；默认 true。
   *
   * 运行投影自动打开面板时传 false：对话不中断，用户正在输入时不抢焦点。
   */
  focus?: boolean
}

/** `useSurfaces()` 的返回值。 */
export interface SurfaceApi {
  /** 当前注册的全部表面。 */
  readonly defs: readonly SurfaceDef[]
  /** 按 id 打开一个表面；id 不存在时只告警。 */
  open(id: string, params?: Record<string, unknown>, options?: SurfaceOpenOptions): void
  /** 关闭当前表面。 */
  close(): void
  /** 当前打开的表面 id。 */
  readonly activeId?: string
  /** 当前打开表面的召唤参数。 */
  readonly activeParams?: Readonly<Record<string, unknown>>
}

/** 表面栈的完整状态：`SurfaceOutlet` 用它渲染当前表面。 */
interface SurfaceStack {
  readonly entry: SurfaceEntry | null
  readonly defs: readonly SurfaceDef[]
  readonly closing: boolean
  close(): void
}

const SurfaceContext = createContext<SurfaceApi | undefined>(undefined)
const StackContext = createContext<SurfaceStack | undefined>(undefined)

/** 读表面上下文；必须在 `SurfaceProvider` 内使用。 */
export function useSurfaces(): SurfaceApi {
  const api = useContext(SurfaceContext)
  if (api === undefined) throw new Error('useSurfaces() 必须在 SurfaceProvider 内使用')
  return api
}

/** 取当前文档里可见表面根节点。 */
function surfaceRoot(): HTMLElement | undefined {
  return document.querySelector<HTMLElement>('[data-surface-root]') ?? undefined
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
 * 表面栈：同一时刻只渲染一个表面；打开新表面替换旧的，Esc/背板/关闭按钮退出。
 *
 * 焦点在召唤点与表面之间往返；纸页/舞台/命令中心按模态处理，面板不阻断对话。
 * 表面由调用方放到页面里的 `SurfaceOutlet` 渲染：面板因此能成为布局里的右列，
 * 纸页/舞台/命令中心仍是固定在视口上的浮层。
 */
export function SurfaceProvider({ defs, children }: SurfaceProviderProps) {
  const [entry, setEntry] = useState<SurfaceEntry | null>(null)
  const [closing, setClosing] = useState(false)
  const triggerRef = useRef<HTMLElement | null>(null)
  const timerRef = useRef<number | undefined>(undefined)
  const entryRef = useRef<SurfaceEntry | null>(null)
  entryRef.current = entry

  const open = useCallback((id: string, params: Record<string, unknown> = {}, options?: SurfaceOpenOptions) => {
    const def = defs.find((candidate) => candidate.id === id)
    if (def === undefined) {
      console.warn(`[studio] 没有注册表面 ${id}`)
      return
    }
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
    // 打开第一个表面时记住召唤点；表面之间切换不覆盖它。自动投影打开的
    // 面板没有召唤点，关闭时也就没有焦点要归还。
    if (entryRef.current === null) {
      triggerRef.current = options?.focus === false
        ? null
        : (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    }
    setEntry({ id, params, focus: options?.focus !== false })
    setClosing(false)
  }, [defs])

  const close = useCallback(() => {
    if (entryRef.current === null) return
    setClosing(true)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined
      setEntry(null)
      setClosing(false)
      const trigger = triggerRef.current
      triggerRef.current = null
      trigger?.focus?.()
    }, 180)
  }, [])

  useEffect(() => () => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
  }, [])

  const api = useMemo<SurfaceApi>(() => ({
    defs,
    open,
    close,
    ...(entry === null ? {} : { activeId: entry.id, activeParams: entry.params }),
  }), [defs, open, close, entry])

  const stack = useMemo<SurfaceStack>(() => ({
    entry,
    defs,
    closing,
    close,
  }), [entry, defs, closing, close])

  return (
    <SurfaceContext.Provider value={api}>
      <StackContext.Provider value={stack}>{children}</StackContext.Provider>
    </SurfaceContext.Provider>
  )
}

export interface SurfaceOutletProps {
  /** 面板头的钉住开关；只对 panel 形态生效。 */
  readonly pin?: SurfacePin
}

/**
 * 当前表面的渲染出口，由页面放在布局里（面板成为右列，浮层不受布局影响）。
 *
 * 焦点：面板不阻断对话，自动打开的面板不抢输入焦点；模态表面内 Tab 循环，
 * Esc 关闭当前表面（面板只在焦点位于表面内时响应 Esc）。
 */
export function SurfaceOutlet({ pin }: SurfaceOutletProps) {
  const stack = useContext(StackContext)
  if (stack === undefined) throw new Error('SurfaceOutlet 必须在 SurfaceProvider 内使用')
  const { entry, defs, closing, close } = stack
  const def = entry === null ? undefined : defs.find((candidate) => candidate.id === entry.id)

  useEffect(() => {
    if (entry !== null && def === undefined) close()
  }, [entry, def, close])

  useEffect(() => {
    if (entry === null || def === undefined) return
    const root = surfaceRoot()
    if (entry.focus) root?.focus()
    const modal = def.kind !== 'panel'
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // 非模态面板不拦下别处的 Esc：焦点还在对话里时，Esc 属于对话。
        const current = surfaceRoot()
        if (!modal && (current === undefined || !current.contains(document.activeElement))) return
        event.preventDefault()
        event.stopPropagation()
        close()
        return
      }
      if (event.key !== 'Tab' || !modal) return
      const current = surfaceRoot()
      if (current === undefined) return
      const list = focusablesOf(current)
      if (list.length === 0) {
        event.preventDefault()
        current.focus()
        return
      }
      const first = list[0]
      const last = list[list.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || active === current || !current.contains(active)) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || active === current || !current.contains(active)) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [entry, def, close])

  if (entry === null || def === undefined) return null
  return (
    <SurfaceFrame
      def={def}
      params={entry.params}
      closing={closing}
      close={close}
      {...(def.kind === 'panel' && pin !== undefined ? { pin } : {})}
    />
  )
}
