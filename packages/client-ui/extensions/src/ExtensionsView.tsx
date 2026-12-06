/**
 * 插件页容器：接 core 数据层，把插件行映射成展示模型，再把动作结果交回面板。
 *
 * 这里不发原始 HTTP 请求：列表/安装/删除/启停/重载都走
 * `@new-harness/client-ui-core/harness-runtime`。成功 toast 只在动作真正成功
 * 后发出；失败同时写进 `actionError` 与错误 toast，不会提示成功。
 *
 * @module @new-harness/client-ui-extensions/ExtensionsView
 */

import { useCallback, useEffect, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import {
  installPlugin,
  installPluginSpec,
  listPlugins,
  reloadPlugin,
  removePlugin,
  setPluginEnabled,
} from '@new-harness/client-ui-core/harness-runtime'
import { ExtensionsPanel } from './ExtensionsPanel.tsx'
import type { PluginViewRow } from './plugin-view.ts'

/** core 返回的插件行；用返回类型声明，core 加字段时这里自动跟上。 */
type CorePluginRow = Awaited<ReturnType<typeof listPlugins>>[number]

/**
 * 把 core 的插件行映射成展示模型；只搬后端真的报了的字段。
 * @param plugin - core 行。
 * @returns 展示行。
 */
function toViewRow(plugin: CorePluginRow): PluginViewRow {
  return {
    name: plugin.name,
    ...(plugin.version === undefined ? {} : { version: plugin.version }),
    ...(plugin.status === undefined ? {} : { status: plugin.status }),
    ...(plugin.error === undefined ? {} : { error: plugin.error }),
    ...(plugin.description === undefined ? {} : { description: plugin.description }),
    ...(plugin.dependencies === undefined ? {} : { dependencies: plugin.dependencies }),
    ...(plugin.permissions === undefined
      ? {}
      : {
        permissions: {
          tools: [...plugin.permissions.tools],
          ...(plugin.permissions.services === undefined ? {} : { services: [...plugin.permissions.services] }),
        },
      }),
    ...(plugin.contentHash === undefined ? {} : { contentHash: plugin.contentHash }),
    ...(plugin.source === undefined ? {} : { source: plugin.source }),
  }
}

/**
 * 把未知异常转成可显示文本。
 * @param error - 异常。
 * @returns 文本。
 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 插件页容器。
 * @returns 页面。
 */
export function ExtensionsView() {
  const pushToast = useUIStore((state) => state.pushToast)
  const [plugins, setPlugins] = useState<readonly PluginViewRow[]>([])
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [busyKey, setBusyKey] = useState<string | undefined>(undefined)

  const load = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setLoading(true)
    try {
      const rows = await listPlugins(signal)
      if (signal?.aborted === true) return
      setPlugins(rows.map(toViewRow))
      setListError(undefined)
    } catch (error) {
      if (signal?.aborted === true) return
      // 刷新失败保留上一份真实列表，只显示读取失败，不把旧数据伪装成最新。
      setListError(errorText(error))
    } finally {
      if (signal?.aborted !== true) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const run = async (key: string, action: () => Promise<unknown>, success: string): Promise<void> => {
    setBusyKey(key)
    setActionError(undefined)
    try {
      await action()
      await load()
      pushToast(success, 'success')
    } catch (error) {
      const message = errorText(error)
      setActionError(message)
      pushToast(`插件操作失败：${message}`, 'error')
    } finally {
      setBusyKey(undefined)
    }
  }

  return (
    <ExtensionsPanel
      plugins={plugins}
      loading={loading}
      listError={listError}
      actionError={actionError}
      busyKey={busyKey}
      onRefresh={() => void load()}
      onReload={(name) => void run(`reload:${name}`, () => reloadPlugin(name), `插件 ${name} 已重载`)}
      onSetEnabled={(name, enabled) => void run(
        `enable:${name}`,
        () => setPluginEnabled(name, enabled),
        `插件 ${name} 已${enabled ? '启用' : '禁用'}`,
      )}
      onRemove={(name) => void run(`remove:${name}`, () => removePlugin(name), `插件 ${name} 已删除`)}
      onInstall={(path) => void run('install', () => installPlugin(path), '插件已安装')}
      onInstallSpec={(spec) => void run('install', () => installPluginSpec(spec), '插件已从 registry 安装')}
    />
  )
}
