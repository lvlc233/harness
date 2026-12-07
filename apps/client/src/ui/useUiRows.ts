import { useEffect, useState } from 'react'
import { DEFAULT_ROWS } from './defaults'
import { loadRowOverrides } from './overrides'
import {
  createPluginRuntime,
  loadPluginBoot,
  mergePluginRows,
  watchPluginRevision,
  type PluginRuntime,
} from '@new-harness/client-ui-plugin-host'
import { resolveRows, type ResolvedRows, type UiRowOverride } from './rows'

/**
 * 启动时装配一次 UI 行，之后跟随启动图 revision 热替换。
 *
 * 装配顺序是默认行 → 插件行（同 id 覆盖内建、新 id 追加）→ `ui.rows.json` 的
 * 覆盖声明，所以部署方仍能改插件挂上来的行。插件行是惰性的：这里只排好行，
 * 插件模块在行首次渲染时才加载。
 *
 * revision 变化时重新拉启动图并 `sync()`：插件制品没变就不动，变了原地替换，
 * 宿主 release 变化或热替换失败才整页重载。SSE 监听与运行时都随卸载清理。
 *
 * @returns 当前生效的 slot 分组。
 */
export function useUiRows(): ResolvedRows {
  const [rows, setRows] = useState<ResolvedRows>(() => resolveRows(DEFAULT_ROWS))
  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    let runtime: PluginRuntime | undefined
    let unsubscribe: (() => void) | undefined
    let stopRevisionWatch: (() => void) | undefined
    let overrides: readonly UiRowOverride[] = []
    let lastRevision: string | null = null
    let syncing = false
    let refreshAgain = false

    /** 用当前运行时与覆盖声明重算行。 */
    const publish = (): void => {
      if (cancelled || runtime === undefined) return
      setRows(resolveRows(mergePluginRows(DEFAULT_ROWS, runtime.rows()), overrides))
    }

    /**
     * 拉新启动图并热替换；读到空启动图时保持现状，不误清空插件行。
     *
     * 一次只跑一个；期间再来事件就再跑一轮，保证最后一次 revision 生效。
     */
    const refresh = async (): Promise<void> => {
      if (cancelled || runtime === undefined) return
      if (syncing) {
        refreshAgain = true
        return
      }
      syncing = true
      try {
        do {
          refreshAgain = false
          const next = await loadPluginBoot(controller.signal)
          if (cancelled || runtime === undefined) return
          if (next.revision === null || next.revision === lastRevision) continue
          lastRevision = next.revision
          await runtime.sync(next)
        } while (refreshAgain && !cancelled)
      } finally {
        syncing = false
      }
    }

    void Promise.all([loadRowOverrides(), loadPluginBoot(controller.signal)]).then(
      ([loadedOverrides, boot]) => {
        if (cancelled) return
        overrides = loadedOverrides
        lastRevision = boot.revision
        runtime = createPluginRuntime(boot)
        unsubscribe = runtime.subscribe(publish)
        if (boot.entries.length > 0 || overrides.length > 0) publish()
        stopRevisionWatch = watchPluginRevision(boot.revision, {
          onChange: () => {
            void refresh()
          },
        })
      },
    )
    return () => {
      cancelled = true
      controller.abort()
      stopRevisionWatch?.()
      unsubscribe?.()
      runtime?.dispose().catch(() => {})
    }
  }, [])
  return rows
}
