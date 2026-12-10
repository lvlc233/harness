import { Suspense } from 'react'
import { Icon } from '../ui/icons'
import { ErrorBoundary } from '../ui/ErrorBoundary'
import type { SurfaceDef, SurfaceRenderProps } from '../runtime/surfaces'

/** 面板头的钉住开关：钉住后运行结束不自动收起；取消钉住时若运行已结束就重新排收起。 */
export interface SurfacePin {
  readonly pinned: boolean
  onToggle(): void
}

export interface SurfaceFrameProps {
  def: SurfaceDef
  params: Record<string, unknown>
  closing: boolean
  close: () => void
  /** 只有 panel 形态渲染它；投影不管理的面板不传。 */
  pin?: SurfacePin
}

/**
 * 表面的外壳：面板、纸页、舞台共用同一套头与内容槽；命令中心没有头，内容
 * 自己负责搜索框与键盘导航。退场动画由 `is-closing` 触发，卸载由 provider 计时。
 *
 * 根节点上的 `data-surface-id` 让焦点与 Esc 在多个面板并存时找对目标。
 */
export function SurfaceFrame({ def, params, closing, close, pin }: SurfaceFrameProps) {
  const Body = def.component
  const bodyProps: SurfaceRenderProps = { close, params }
  const className = `surface ${def.kind}${closing ? ' is-closing' : ''}`

  if (def.kind === 'command') {
    return (
      <div
        className={className}
        role="dialog"
        aria-modal="true"
        aria-label={def.title}
        data-surface-root
        data-surface-id={def.id}
        tabIndex={-1}
      >
        <Body {...bodyProps} />
      </div>
    )
  }

  const content = (
    <>
      <header className="surface-head">
        {def.icon === undefined ? null : (
          <span className="surface-icon">
            <Icon name={def.icon} size={16} />
          </span>
        )}
        <h2 className="surface-title">{def.title}</h2>
        <div className="surface-actions">
          {pin === undefined ? null : (
            <button
              type="button"
              className="icon-button surface-pin"
              data-active={pin.pinned ? 'true' : undefined}
              aria-pressed={pin.pinned}
              aria-label={pin.pinned ? '取消钉住面板' : '钉住面板'}
              title={pin.pinned ? '取消钉住：运行结束后照常收起' : '钉住：运行结束后不自动收起'}
              onClick={pin.onToggle}
            >
              <Icon name="pin" size={15} />
            </button>
          )}
          <button type="button" className="icon-button surface-close" onClick={close} aria-label="关闭">
            <Icon name="close" size={16} />
          </button>
        </div>
      </header>
      <div className={`surface-body${def.kind === 'stage' ? ' bleed' : ''}`}>
        <ErrorBoundary>
          <Suspense fallback={<div className="surface-loading" role="status">载入中…</div>}>
            <Body {...bodyProps} />
          </Suspense>
        </ErrorBoundary>
      </div>
    </>
  )

  if (def.kind === 'panel') {
    return (
      <aside
        className={className}
        role="dialog"
        aria-label={def.title}
        data-surface-root
        data-surface-id={def.id}
        tabIndex={-1}
      >
        {content}
      </aside>
    )
  }

  return (
    <>
      <div className={`surface-backdrop${closing ? ' is-closing' : ''}`} aria-hidden="true" onClick={close} />
      <section
        className={className}
        role="dialog"
        aria-modal="true"
        aria-label={def.title}
        data-surface-root
        data-surface-id={def.id}
        tabIndex={-1}
      >
        {content}
      </section>
    </>
  )
}
