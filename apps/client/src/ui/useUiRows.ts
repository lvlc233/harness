import { useEffect, useState } from 'react'
import { DEFAULT_ROWS } from './defaults'
import { loadRowOverrides } from './overrides'
import { resolveRows, type ResolvedRows } from './rows'

/**
 * 启动时装配一次 UI 行：先用默认行渲染，取到覆盖文件后再替换。
 *
 * 覆盖文件放在 `public/ui.rows.json`；没有这个文件（或内容坏了）时保持默认。
 *
 * @returns 当前生效的 slot 分组。
 */
export function useUiRows(): ResolvedRows {
  const [rows, setRows] = useState<ResolvedRows>(() => resolveRows(DEFAULT_ROWS))
  useEffect(() => {
    let cancelled = false
    void loadRowOverrides().then((overrides) => {
      if (cancelled || overrides.length === 0) return
      setRows(resolveRows(DEFAULT_ROWS, overrides))
    })
    return () => {
      cancelled = true
    }
  }, [])
  return rows
}
