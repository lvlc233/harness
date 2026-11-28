import { useEffect, useState } from 'react'
import { DEFAULT_ROWS } from './defaults'
import { loadRowOverrides } from './overrides'
import {
  createPluginRuntime,
  loadPluginBoot,
  mergePluginRows,
  watchPluginRevision,
} from './plugins'
import { resolveRows, type ResolvedRows } from './rows'

/**
 * 启动时装配一次 UI 行：先用默认行渲染，取到启动图与覆盖文件后再替换。
 *
 * 装配顺序是默认行 → 插件行（同 id 覆盖内建、新 id 追加）→ `ui.rows.json` 的
 * 覆盖声明，所以部署方仍能改插件挂上来的行。插件行是惰性的：这里只排好行，
 * 插件模块在行首次渲染时才加载。启动图 revision 变化时整页重载。
 *
 * @returns 当前生效的 slot 分组。
 */
export function useUiRows(): ResolvedRows {
  const [rows, setRows] = useState<ResolvedRows>(() => resolveRows(DEFAULT_ROWS))
  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    let stopRevisionWatch: (() => void) | undefined
    void Promise.all([loadRowOverrides(), loadPluginBoot(controller.signal)]).then(
      ([overrides, boot]) => {
        if (cancelled) return
        stopRevisionWatch = watchPluginRevision(boot.revision)
        if (overrides.length === 0 && boot.entries.length === 0) return
        const runtime = createPluginRuntime(boot)
        setRows(resolveRows(mergePluginRows(DEFAULT_ROWS, runtime.rows), overrides))
      },
    )
    return () => {
      cancelled = true
      controller.abort()
      stopRevisionWatch?.()
    }
  }, [])
  return rows
}
