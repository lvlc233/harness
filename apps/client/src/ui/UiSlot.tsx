import type { ReactNode } from 'react'
import { RowErrorBoundary } from './ErrorBoundary'
import type { ResolvedRows, UiSlot as UiSlotName } from './rows'

/** `<UiSlot>` 的属性。 */
export interface UiSlotProps {
  /** 要渲染的挂载点。 */
  readonly name: UiSlotName
  /** 已解析的行，由宿主的 `useUiRows()` 提供。 */
  readonly rows: ResolvedRows
  /** 只渲染这一行；缺省渲染整个 slot。 */
  readonly id?: string
  /** 额外传给行组件的属性；行组件按需读取，多余属性会被忽略。 */
  readonly rowProps?: Record<string, unknown>
}

/**
 * 渲染一个 slot 里的行，每行各自包一个错误边界。
 *
 * 渲染结果只是行组件本身，不额外加 DOM 包裹，宿主原来的布局结构保持原样。
 *
 * @param props - 挂载点、行集合与可选的 id 过滤/透传属性。
 * @returns 行组件列表。
 */
export function UiSlot({ name, rows, id, rowProps }: UiSlotProps): ReactNode {
  const list = id === undefined ? rows[name] : rows[name].filter((row) => row.id === id)
  return (
    <>
      {list.map((row) => {
        const Component = row.component
        return (
          <RowErrorBoundary key={row.id}>
            <Component {...(rowProps ?? {})} />
          </RowErrorBoundary>
        )
      })}
    </>
  )
}
