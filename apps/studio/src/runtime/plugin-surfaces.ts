import { createElement, useEffect, useMemo, useState, type ComponentType } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { readRecordView, readSessionBudget, readUsage, writeSessionBudget } from '@new-harness/client-ui-core/harness-runtime'
import {
  createPluginRuntime,
  loadPluginBoot,
  watchPluginRevision,
  type PluginRuntime,
  type UiPluginRow,
} from '@new-harness/client-ui-plugin-host'
import type { SurfaceDef, SurfaceKind, SurfaceRenderProps } from './surfaces'
import { useSessionRows } from './session-rows'

/** 插件行在 Studio 里的表面形态：stage→舞台、inspector→面板、dock→悬浮小窗、overlay→纸页。 */
function kindOf(slot: UiPluginRow['slot']): SurfaceKind {
  if (slot === 'stage') return 'stage'
  if (slot === 'inspector') return 'panel'
  if (slot === 'dock') return 'popover'
  return 'sheet'
}

/** 只有打开的行订阅会话目录。目录更新只改变属性，插件组件仍是同一个实例。 */
function pluginSurface(Plugin: UiPluginRow['component']): ComponentType<SurfaceRenderProps> {
  return function PluginSurface(props) {
    const id = useUIStore((state) => state.activeSessionId)
    const rows = useSessionRows()
    const select = useUIStore((state) => state.setActiveSession)
    const refresh = useUIStore((state) => state.refreshSessions)
    const error = useUIStore((state) => state.sessionsError)
    return createElement(Plugin, {
      ...props,
      session: { id, rows, select, refresh, error, readRecordView, readUsage, readSessionBudget, writeSessionBudget },
    })
  }
}

/**
 * 把插件行映射成可召唤表面。
 *
 * 行组件已经是惰性组件：表面第一次被打开时才加载插件模块。同 id 的行后来者
 * 覆盖先前者，不会产生两个入口。
 */
function defsFromRows(rows: readonly UiPluginRow[]): SurfaceDef[] {
  const byId = new Map<string, SurfaceDef>()
  for (const row of rows) {
    const id = `plugin:${row.id}`
    if (byId.has(id)) console.warn(`[studio] 插件行 ${row.id} 重复，后出现的覆盖先前的`)
    byId.set(id, {
      id,
      title: row.title ?? row.id,
      kind: kindOf(row.slot),
      group: '插件',
      icon: 'extensions',
      keywords: ['插件', 'plugin', row.id],
      // dock 行由会话条的常驻 chip 打开，不在命令中心再列一遍；label 用插件标题。
      ...(row.slot === 'dock'
        ? { hidden: true, dock: { label: row.title ?? row.id } }
        : {}),
      component: pluginSurface(row.component),
    })
  }
  return [...byId.values()]
}

/** 插件表面与告警。 */
export interface PluginSurfacesState {
  readonly defs: readonly SurfaceDef[]
  readonly warnings: readonly string[]
}

/**
 * UI 插件表面：读启动图、应用插件、把行变成表面，并跟随 revision 热替换。
 *
 * 这是“组件来自插件”的唯一入口：内建表面来自 registry，插件表面来自这里，
 * 两者在 App 里合成同一份注册表。没有插件是合法状态。
 */
export function usePluginSurfaces(): PluginSurfacesState {
  const [rows, setRows] = useState<readonly UiPluginRow[]>([])
  const [warnings, setWarnings] = useState<readonly string[]>([])

  useEffect(() => {
    let disposed = false
    let runtime: PluginRuntime | undefined
    let stopWatch: (() => void) | undefined
    const controller = new AbortController()
    let lastRevision: string | null = null
    let syncing = false
    let refreshAgain = false
    const collected: string[] = []

    const publish = (): void => {
      if (disposed || runtime === undefined) return
      setRows(runtime.rows())
      setWarnings([...collected])
    }

    const refresh = async (): Promise<void> => {
      if (disposed || runtime === undefined) return
      if (syncing) {
        refreshAgain = true
        return
      }
      syncing = true
      try {
        do {
          refreshAgain = false
          const next = await loadPluginBoot(controller.signal)
          if (disposed || runtime === undefined) return
          if (next.revision === null || next.revision === lastRevision) continue
          lastRevision = next.revision
          collected.push(...next.warnings)
          await runtime.sync(next)
          publish()
        } while (refreshAgain && !disposed)
      } finally {
        syncing = false
      }
    }

    void loadPluginBoot(controller.signal).then((boot) => {
      if (disposed) return
      collected.push(...boot.warnings)
      lastRevision = boot.revision
      runtime = createPluginRuntime(boot, {
        warn: (message: string, detail?: unknown) => {
          collected.push(message)
          console.warn('[ui-plugins]', message, detail ?? '')
        },
      })
      runtime.subscribe(publish)
      publish()
      stopWatch = watchPluginRevision(boot.revision, {
        onChange: () => {
          void refresh()
        },
      })
    })

    return () => {
      disposed = true
      controller.abort()
      stopWatch?.()
      void runtime?.dispose()
      runtime = undefined
    }
  }, [])

  const defs = useMemo(() => defsFromRows(rows), [rows])
  return { defs, warnings }
}
