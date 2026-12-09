import { useCallback, useEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { SessionBudgetStatus } from '@new-harness/client-ui-core/harness-runtime'
import { Icon, type IconName } from '../../ui/icons'

/**
 * 内容表面的共用零件：按钮、标签、空态、错误、加载骨架、节标题与数据读取钩子。
 *
 * 这一层没有业务判断：它只把「加载 / 空 / 错」三种状态做成同一套视觉，让每个
 * 表面自己声明数据来源，不在这里猜字段、补默认值。
 */

/** 把未知异常读成可展示文本：Error 用 message，其余原样字符串。 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 一次异步读取的状态。 */
export interface AsyncState<T> {
  /** 最近一次成功读到的数据；读取失败时保留上一次的值。 */
  readonly data?: T
  /** 最近一次失败的服务端原文或连接错误。 */
  readonly error?: string
  /** 是否正在读。 */
  readonly loading: boolean
  /** 重新读一次。 */
  readonly reload: () => void
}

/**
 * 读一次数据：挂载即读，卸载时中止请求，显式 `reload` 才重读。
 *
 * 加载函数每次渲染可以换新闭包，但不会因此触发读取；重读只由 `reload` 发起。
 * @param load - 读取函数，拿到本次读取的取消信号。
 * @returns 数据、错误、加载状态与重读入口。
 */
export function useAsync<T>(load: (signal: AbortSignal) => Promise<T>): AsyncState<T> {
  const loadRef = useRef(load)
  loadRef.current = load
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true })
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let alive = true
    setState((previous) => ({ ...previous, loading: true, error: undefined }))
    void (async () => {
      try {
        const data = await loadRef.current(controller.signal)
        if (alive) setState({ data, loading: false })
      } catch (error) {
        if (!alive || controller.signal.aborted) return
        setState((previous) => ({ data: previous.data, error: errorText(error), loading: false }))
      }
    })()
    return () => {
      alive = false
      controller.abort()
    }
  }, [nonce])

  const reload = useCallback(() => setNonce((value) => value + 1), [])
  return { ...state, reload }
}

/**
 * 轮询：立即读一次，之后每次读完再排下一次（不叠加请求），卸载时停。
 * @param run - 每次读取；失败要在函数内自己落成状态，不向外抛。
 * @param intervalMs - 间隔毫秒；小于等于 0 时不轮询。
 */
export function usePoll(run: () => Promise<void>, intervalMs: number): void {
  const runRef = useRef(run)
  runRef.current = run

  useEffect(() => {
    let alive = true
    let timer: number | undefined
    const loop = async (): Promise<void> => {
      if (!alive) return
      try {
        await runRef.current()
      } catch {
        // 读取函数自己记录失败；这里只保证下一轮还排得上。
      }
      if (alive && intervalMs > 0) timer = window.setTimeout(() => void loop(), intervalMs)
    }
    void loop()
    return () => {
      alive = false
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [intervalMs])
}

/** 复制文本到剪贴板，并在 1.4 秒内记住刚复制的是哪一项。 */
export interface CopyState {
  /** 刚复制成功的键；超时后清空。 */
  readonly copied?: string
  /** 复制文本；失败时静默（剪贴板权限由浏览器决定，不伪造“已复制”）。 */
  readonly copy: (text: string, key?: string) => void
}

/**
 * 剪贴板钩子。
 * @returns 刚复制的键与复制函数。
 */
export function useCopy(): CopyState {
  const [copied, setCopied] = useState<string>()
  const timer = useRef<number | undefined>(undefined)

  const copy = useCallback((text: string, key?: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(key ?? text)
      if (timer.current !== undefined) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(undefined), 1400)
    }, () => undefined)
  }, [])

  useEffect(() => () => {
    if (timer.current !== undefined) window.clearTimeout(timer.current)
  }, [])

  return { copied, copy }
}

/** 语义色调；只用于状态点、标签与错误块。 */
export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

/** 动作按钮的语。 */
export type ActionTone = 'quiet' | 'primary' | 'danger'

export interface ActionProps {
  readonly children?: ReactNode
  readonly onClick?: () => void
  readonly tone?: ActionTone
  readonly icon?: IconName
  readonly busy?: boolean
  readonly disabled?: boolean
  readonly title?: string
  readonly label?: string
  readonly type?: 'button' | 'submit'
}

/**
 * 表面里的按钮：安静默认、主操作与危险操作三种，忙碌时禁用自身。
 * @param props - 文案、图标、语气与点击回调。
 * @returns 按钮。
 */
export function Action({
  children,
  onClick,
  tone = 'quiet',
  icon,
  busy = false,
  disabled = false,
  title,
  label,
  type = 'button',
}: ActionProps) {
  const iconOnly = children === undefined && icon !== undefined
  return (
    <button
      type={type}
      className={`sf-action ${tone}${iconOnly ? ' is-icon' : ''}${busy ? ' is-busy' : ''}`}
      onClick={onClick}
      disabled={disabled || busy}
      title={title ?? label}
      aria-label={label ?? title}
      data-busy={busy}
    >
      {busy ? <span className="sf-spinner" aria-hidden="true" /> : icon === undefined ? null : <Icon name={icon} size={14} />}
      {children === undefined ? null : <span>{children}</span>}
    </button>
  )
}

/** 一枚状态标签。 */
export function Chip({ tone = 'neutral', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span className="sf-chip" data-tone={tone} title={title}>
      {children}
    </span>
  )
}

/** 只读标记：明确告诉用户这一块没有写入路径。 */
export function ReadOnly() {
  return (
    <span className="sf-chip" data-tone="neutral">
      <Icon name="lock" size={11} />
      只读
    </span>
  )
}

/** 状态点：只表示后端报告的状态，不推断。 */
export function Dot({ tone = 'neutral', pulse = false }: { tone?: Tone; pulse?: boolean }) {
  return <span className="sf-dot" data-tone={tone} data-pulse={pulse} aria-hidden="true" />
}

/** 空态：一句是什么、一句为什么空。 */
export function Empty({ icon = 'info', title, detail }: { icon?: IconName; title: string; detail?: ReactNode }) {
  return (
    <div className="sf-empty">
      <span className="sf-empty-icon">
        <Icon name={icon} size={18} />
      </span>
      <p className="sf-empty-title">{title}</p>
      {detail === undefined ? null : <p className="sf-empty-detail">{detail}</p>}
    </div>
  )
}

/** 错误块：原样显示服务端消息，可选重试。 */
export function Failure({ message, onRetry, retryLabel = '重试' }: { message: string; onRetry?: () => void; retryLabel?: string }) {
  return (
    <div className="sf-error" role="alert">
      <Icon name="alert" size={15} />
      <p className="sf-error-text">{message}</p>
      {onRetry === undefined ? null : (
        <Action icon="refresh" label={retryLabel} onClick={onRetry} />
      )}
    </div>
  )
}

/** 加载骨架：几行细线，不闪大块。 */
export function Loading({ rows = 3, label = '正在读取' }: { rows?: number; label?: string }) {
  return (
    <div className="sf-loading" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, index) => (
        <span key={index} className="sf-loading-line" data-index={index % 3} />
      ))}
    </div>
  )
}

/** 节标题：小号字、可选说明与右侧动作。 */
export function Section({
  title,
  hint,
  actions,
  children,
  id,
  rootRef,
  focus = false,
}: {
  title: string
  hint?: ReactNode
  actions?: ReactNode
  children: ReactNode
  id?: string
  /** 节根节点；用于把某一节滚进视野。 */
  rootRef?: Ref<HTMLElement>
  /** 被从别处点名打开的那一节：加一条强调边，用户一眼看到落点。 */
  focus?: boolean
}) {
  return (
    <section
      className="sf-section"
      aria-label={title}
      ref={rootRef}
      data-focus={focus ? 'true' : undefined}
    >
      <header className="sf-section-head">
        <h3 className="sf-section-title" id={id}>{title}</h3>
        {hint === undefined ? null : <span className="sf-section-hint">{hint}</span>}
        {actions === undefined ? null : <div className="sf-section-actions">{actions}</div>}
      </header>
      {children}
    </section>
  )
}

/** 一行「标签 —— 值」；值可以是任意节点。 */
export interface KeyValueRow {
  readonly label: string
  readonly value: ReactNode
  /** 值用等宽字体展示（路径、id、哈希）。 */
  readonly mono?: boolean
}

/** 事实表：两列对齐，左列是字段名。 */
export function KeyValues({ rows }: { rows: readonly KeyValueRow[] }) {
  return (
    <dl className="sf-kv">
      {rows.map((row) => (
        <div className="sf-kv-row" key={row.label}>
          <dt>{row.label}</dt>
          <dd className={row.mono === true ? 'sf-mono' : undefined}>{row.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** 用量条：ratio 未知时不画填充，只写「未知」。 */
export function Meter({ label, detail, ratio }: { label: string; detail: ReactNode; ratio?: number }) {
  const width = ratio === undefined ? 0 : Math.max(0, Math.min(1, ratio)) * 100
  return (
    <div className="sf-meter">
      <div className="sf-meter-head">
        <span>{label}</span>
        <span className="sf-meter-detail">{detail}</span>
      </div>
      <div className="sf-meter-track" data-unknown={ratio === undefined}>
        {ratio === undefined ? null : <span className="sf-meter-fill" style={{ width: `${width}%` }} />}
      </div>
    </div>
  )
}

/** 宿主的 `/api/status` 载荷（只读展示用；缺字段就是未知）。 */
export interface HostStatusPayload {
  readonly schemaVersion?: number
  readonly sessionId?: string
  readonly home?: string
  readonly cwd?: string
  readonly model?: string
  readonly provider?: string
  readonly accepting?: boolean
  readonly closing?: boolean
  readonly storageHealthy?: boolean
  readonly plan?: boolean
  readonly budget?: SessionBudgetStatus
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number }
  readonly context?: {
    readonly estimatedInputTokens?: number
    readonly contextWindow?: number
    readonly ratio?: number
    readonly partial?: boolean
  }
}

/** 宿主的 `/api/profile` 载荷（只读展示用）。 */
export interface HostProfilePayload {
  readonly name?: string
  readonly dir?: string
  readonly bundles?: readonly string[]
  readonly rows?: readonly string[]
  readonly sessionRows?: readonly string[]
  readonly warnings?: readonly string[]
}

/**
 * 宿主当前打开的会话与界面里选中的会话不一致时的提示。
 *
 * `/api/usage`、`/api/trace`、`/api/jobs` 只认宿主当前会话；如果界面选中的是
 * 另一个（或还没打开），数据就不是这一屏的会话的。这里只陈述事实，不冒充。
 */
export function SessionScopeNote({ hostSessionId }: { hostSessionId?: string }) {
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  if (hostSessionId === undefined || hostSessionId === '') {
    return <p className="sf-note">宿主没有报告当前会话 id。</p>
  }
  if (activeSessionId === '' || activeSessionId === hostSessionId) return null
  return (
    <p className="sf-note" data-tone="warning">
      宿主当前会话是 <code>{hostSessionId}</code>，界面选中的是 <code>{activeSessionId}</code>；这一屏的数据来自宿主当前会话。
    </p>
  )
}

/** 把字节数写成人类可读的短标签。 */
export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '未知'
  if (value < 1024) return `${Math.round(value)} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}
