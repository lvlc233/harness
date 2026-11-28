import { useEffect, useState } from 'react'
import { DEFAULT_ROWS } from './defaults'
import { loadRowOverrides } from './overrides'
import { loadUiPlugins, mergePluginRows } from './plugins'
import { resolveRows, type ResolvedRows } from './rows'

/**
 * 启动时装配一次 UI 行：先用默认行渲染，取到插件行与覆盖文件后再替换。
 *
 * 装配顺序是默认行 → 插件行（同 id 覆盖内建、新 id 追加）→ `ui.rows.json` 的
 * 覆盖声明，所以部署方仍能改插件挂上来的行。没有插件也没有覆盖文件时保持
 * 默认行，不额外触发一次渲染。
 *
 * @returns 当前生效的 slot 分组。
 */
export function useUiRows(): ResolvedRows {
  const [rows, setRows] = useState<ResolvedRows>(() => resolveRows(DEFAULT_ROWS))
  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    void Promise.all([loadRowOverrides(), loadUiPlugins(controller.signal)]).then(
      ([overrides, pluginRows]) => {
        if (cancelled) return
        if (overrides.length === 0 && pluginRows.length === 0) return
        setRows(resolveRows(mergePluginRows(DEFAULT_ROWS, pluginRows), overrides))
      },
    )
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [])
  return rows
}
