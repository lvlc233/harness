/**
 * 浏览器侧 UI 插件运行时：从 `/ui-plugins/index.json` 发现插件，动态加载它的
 * ESM 入口，把插件声明的行归一化后合并进默认行。
 *
 * 插件不自己 `import React`，而是从宿主拿 `api`（`React` / `h` / `Fragment`），
 * 避免页面里出现第二份 React。加载失败只告警并跳过该插件，不影响页面。
 *
 * @module apps/client/src/ui/plugins
 */
import * as React from 'react'
import type { ReactNode } from 'react'
import type { UiRow, UiSlot } from './rows'

/** 插件发现文件的位置。 */
const INDEX_URL = '/ui-plugins/index.json'

/** 合法挂载点，用于运行时校验插件声明。 */
const SLOT_NAMES: ReadonlySet<string> = new Set<UiSlot>(['stage', 'overlay', 'inspector'])

/** 插件索引里的一条：插件名与它的 ESM 入口地址。 */
interface PluginIndexEntry {
  /** 插件名，只用于日志与说明。 */
  readonly name: string
  /** 入口地址，形如 `/ui-plugins/<name>.js`。 */
  readonly url: string
}

/**
 * 传给插件 `render` 的宿主 React 绑定。
 *
 * 插件用这份绑定建元素、读 hooks，因此插件包不需要把 React 打进自己的产物。
 */
export interface UiPluginApi {
  /** 宿主 React 命名空间。 */
  readonly React: typeof React
  /** `React.createElement` 的简写。 */
  readonly h: typeof React.createElement
  /** `React.Fragment` 的简写。 */
  readonly Fragment: typeof React.Fragment
}

/** 插件声明的一行；`render` 由宿主在装配时包装成行组件。 */
export interface UiPluginRowDef {
  /** slot 内唯一的行标识；与内建行同 id 时覆盖它。 */
  readonly id: string
  /** 行所属挂载点，以插件声明为准。 */
  readonly slot: UiSlot
  /** 人类可读的名字，只用于说明与调试。 */
  readonly title?: string
  /** 同 slot 内的排序值，缺省为 0。 */
  readonly order?: number
  /** 行渲染函数，拿行属性与宿主 React 绑定。 */
  readonly render: (props: Record<string, unknown>, api: UiPluginApi) => ReactNode
}

/** 宿主给插件的运行时绑定；单例，所有插件共享同一份 React。 */
const PLUGIN_API: UiPluginApi = { React, h: React.createElement, Fragment: React.Fragment }

/**
 * 把插件的导出值归一化成可用的行声明；逐条丢弃非法项。
 *
 * 校验三件事：`id` 非空字符串、`slot` 是已知挂载点、`render` 是函数。可选的
 * `title` 只接受字符串，`order` 只接受有限数字；其余字段忽略。
 *
 * @param value - 插件模块导出的对象（`rows` 为其行声明数组）。
 * @returns 校验通过的行声明；形状不认识时为空数组。
 */
export function normalizePlugin(value: unknown): UiPluginRowDef[] {
  if (typeof value !== 'object' || value === null) return []
  const rows = (value as { rows?: unknown }).rows
  if (!Array.isArray(rows)) return []
  const defs: UiPluginRowDef[] = []
  for (const entry of rows) {
    if (typeof entry !== 'object' || entry === null) continue
    const item = entry as Record<string, unknown>
    if (typeof item.id !== 'string' || item.id === '') continue
    if (typeof item.slot !== 'string' || !SLOT_NAMES.has(item.slot)) continue
    if (typeof item.render !== 'function') continue
    const def: { -readonly [K in keyof UiPluginRowDef]: UiPluginRowDef[K] } = {
      id: item.id,
      slot: item.slot as UiSlot,
      render: item.render as UiPluginRowDef['render'],
    }
    if (typeof item.title === 'string') def.title = item.title
    if (typeof item.order === 'number' && Number.isFinite(item.order)) def.order = item.order
    defs.push(def)
  }
  return defs
}

/**
 * 把插件行合并进默认行：同 id 覆盖内建行（组件、标题、排序、slot 都换成插件
 * 的），新 id 追加到末尾。
 *
 * 覆盖保持内建行的位置，这样 `order` 相等时仍沿用默认顺序；函数不改入参。
 *
 * @param defaults - 内建默认行。
 * @param pluginRows - 已经归一化的插件行，按插件加载顺序排列。
 * @returns 合并后的行数组，可直接交给 `resolveRows()` 分组排序。
 */
export function mergePluginRows(
  defaults: readonly UiRow[],
  pluginRows: readonly UiPluginRowDef[],
): UiRow[] {
  const rows: UiRow[] = defaults.map((row) => ({ ...row }))
  for (const def of pluginRows) {
    const component = (props: Record<string, unknown>): ReactNode => def.render(props, PLUGIN_API)
    const row: UiRow = {
      id: def.id,
      slot: def.slot,
      component,
      ...(def.title === undefined ? {} : { title: def.title }),
      ...(def.order === undefined ? {} : { order: def.order }),
    }
    const index = rows.findIndex((entry) => entry.id === def.id)
    if (index < 0) rows.push(row)
    else rows[index] = row
  }
  return rows
}

/**
 * 判断取消信号是否已中止。
 *
 * @param signal - 可选的取消信号。
 * @returns 已中止时为 true。
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/**
 * 读取插件索引；404、坏 JSON 或不认识的形状都当作"没有插件"。
 *
 * @param signal - 取消信号；中止后不再发起新请求。
 * @returns 可用的索引条目；索引不可用时为空数组。
 */
async function loadPluginIndex(signal?: AbortSignal): Promise<PluginIndexEntry[]> {
  try {
    const response = await fetch(INDEX_URL, {
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) return []
    const value: unknown = await response.json()
    if (typeof value !== 'object' || value === null) return []
    const plugins = (value as { plugins?: unknown }).plugins
    if (!Array.isArray(plugins)) return []
    const entries: PluginIndexEntry[] = []
    for (const entry of plugins) {
      if (typeof entry !== 'object' || entry === null) continue
      const item = entry as Record<string, unknown>
      if (typeof item.name !== 'string' || item.name === '') continue
      if (typeof item.url !== 'string' || item.url === '') continue
      entries.push({ name: item.name, url: item.url })
    }
    return entries
  } catch {
    return []
  }
}

/**
 * 加载全部 UI 插件，返回它们声明的行（尚未与内建行合并）。
 *
 * 插件用动态 `import()` 载入；变量 URL 让 Vite 保留运行时导入，不尝试打包。
 * 某个插件 404、语法错或导出不合法时只 `console.warn` 并跳过，其余插件照常。
 *
 * @param signal - 取消信号；中止后停止加载并返回空数组。
 * @returns 按插件顺序拼接、已归一化的行声明。
 */
export async function loadUiPlugins(signal?: AbortSignal): Promise<UiPluginRowDef[]> {
  if (isAborted(signal)) return []
  const entries = await loadPluginIndex(signal)
  const defs: UiPluginRowDef[] = []
  for (const entry of entries) {
    if (isAborted(signal)) break
    try {
      const module: unknown = await import(/* @vite-ignore */ entry.url)
      const exported = (module as { default?: unknown }).default
        ?? (module as { plugin?: unknown }).plugin
      if (typeof exported !== 'object' || exported === null) {
        console.warn('[ui-plugins] skipped plugin without an exported object:', entry.name)
        continue
      }
      const rows = normalizePlugin(exported)
      if (rows.length === 0) {
        console.warn('[ui-plugins] skipped plugin without a valid row:', entry.name)
        continue
      }
      defs.push(...rows)
    } catch (error) {
      console.warn('[ui-plugins] skipped plugin that failed to load:', entry.name, error)
    }
  }
  return isAborted(signal) ? [] : defs
}
