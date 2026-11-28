import type { ComponentType } from 'react'

/** 内容区挂载点：主区域视图、全局浮层、右侧活动面板。 */
export type UiSlot = 'stage' | 'overlay' | 'inspector'

/** 一行可装配的界面内容；id 在同一个 slot 内唯一。 */
export interface UiRow {
  /** slot 内唯一的行标识，也是覆盖文件里的 id。 */
  readonly id: string
  /** 行所属挂载点。 */
  readonly slot: UiSlot
  /** 行渲染的组件。 */
  readonly component: ComponentType<any>
  /** 人类可读的名字，只用于说明与调试。 */
  readonly title?: string
  /** 同 slot 内的排序值，缺省为 0；相等时保持默认顺序。 */
  readonly order?: number
}

/** 覆盖某一行的声明：删除、换组件或改标题/排序。 */
export interface UiRowOverride {
  /** 要覆盖的行 id；不存在时该条覆盖被忽略。 */
  readonly id: string
  /** `true` 时删除这一行。 */
  readonly disabled?: boolean
  /** 换成另一个现有行的组件（id 保持被覆盖行的）。 */
  readonly use?: string
  /** 覆盖标题。 */
  readonly title?: string
  /** 覆盖排序值。 */
  readonly order?: number
}

/** 按 slot 分好组、排好序的最终行。 */
export type ResolvedRows = Record<UiSlot, readonly UiRow[]>

const SLOTS: readonly UiSlot[] = ['stage', 'overlay', 'inspector']

/**
 * 把默认行与覆盖声明合成最终的 slot 分组。
 *
 * 覆盖按数组顺序逐条生效（后写覆盖先写）；`disabled` 立即删除该行，之后的
 * 覆盖因找不到行而被忽略；`use` 取当前已解析行的组件，所以多条 `use` 可以
 * 串起来，指向已删除的行则保持原组件。未知 id 的覆盖被忽略。函数不改入参。
 *
 * @param defaults - 各包 manifest 收集来的默认行。
 * @param overrides - 覆盖声明，按顺序应用。
 * @returns 每个 slot 一组按 `order` 稳定排序的行。
 */
export function resolveRows(
  defaults: readonly UiRow[],
  overrides: readonly UiRowOverride[] = [],
): ResolvedRows {
  let rows: UiRow[] = defaults.map((row) => ({ ...row }))
  for (const override of overrides) {
    const index = rows.findIndex((row) => row.id === override.id)
    if (index < 0) continue
    if (override.disabled === true) {
      rows = rows.filter((row) => row.id !== override.id)
      continue
    }
    const current = rows[index]
    if (current === undefined) continue
    const next: { -readonly [K in keyof UiRow]: UiRow[K] } = { ...current }
    if (override.title !== undefined) next.title = override.title
    if (override.order !== undefined) next.order = override.order
    if (override.use !== undefined) {
      const source = rows.find((row) => row.id === override.use)
      if (source !== undefined) next.component = source.component
    }
    rows[index] = next
  }
  const grouped: Record<UiSlot, UiRow[]> = { stage: [], overlay: [], inspector: [] }
  for (const row of rows) grouped[row.slot].push(row)
  for (const slot of SLOTS) grouped[slot].sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
  return grouped
}
