/**
 * 浏览器侧 UI 插件运行时：宿主把各插件包清单合成为启动图
 * （`/ui-plugins/boot.json`），本模块校验启动图、把插件的行做成按需加载的
 * React 组件，再交给 `resolveRows()` 与内建行、覆盖文件一起装配。
 *
 * 插件不自己 `import React`，而是从宿主拿 `api`（`React` / `h` / `Fragment`），
 * 避免页面里出现第二份 React。插件模块在行首次渲染时才 `import()`，同一插件
 * 的 `apply()` 只调一次；`inject` 声明的依赖先应用。任何一步失败都只告警并让
 * 该行渲染 `null`，不影响其余行。
 *
 * @module apps/client/src/ui/plugins
 */
import * as React from 'react'
import type { ComponentType, ReactNode } from 'react'
import type { UiRow, UiSlot } from './rows'

/** 启动图端点的位置。 */
const BOOT_URL = '/ui-plugins/boot.json'

/** revision 变更推送端点的位置。 */
const EVENTS_URL = '/ui-plugins/events'

/** 合法挂载点，用于运行时校验插件声明。 */
const SLOT_NAMES: ReadonlySet<string> = new Set<UiSlot>(['stage', 'overlay', 'inspector'])

/**
 * 传给插件 `apply` 与行 `render` 的宿主 React 绑定。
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

/** 宿主给插件的运行时绑定；单例，所有插件共享同一份 React。 */
const PLUGIN_API: UiPluginApi = { React, h: React.createElement, Fragment: React.Fragment }

/** 启动图里的一行声明；组件由插件 `apply()` 返回的 `render` 表提供。 */
export interface UiPluginRowDef {
  /** slot 内唯一的行标识；与内建行同 id 时覆盖它。 */
  readonly id: string
  /** 行所属挂载点，以清单声明为准。 */
  readonly slot: UiSlot
  /** 人类可读的名字，只用于说明与调试。 */
  readonly title?: string
  /** 同 slot 内的排序值，缺省为 0。 */
  readonly order?: number
}

/** 启动图里的一个插件：包名、客户端模块地址、依赖与它声明的行。 */
export interface PluginBootEntry {
  /** 插件包名，同时是 `apply()` 结果与 `inject` 依赖的键。 */
  readonly id: string
  /** 插件客户端模块地址，形如 `/ui-plugins/<dir>/client.js`。 */
  readonly url: string
  /** 需要在当前插件之前应用的其他插件包名。 */
  readonly inject: readonly string[]
  /** 插件声明的行；可以为空。 */
  readonly rows: readonly UiPluginRowDef[]
}

/** 宿主合成的启动图。 */
export interface PluginBoot {
  /** 清单内容的稳定指纹；不可用时为 `null`。 */
  readonly revision: string | null
  /** 已按依赖拓扑排序的插件条目。 */
  readonly entries: readonly PluginBootEntry[]
  /** 宿主丢弃某些插件/行时给出的说明，仅供日志。 */
  readonly warnings: readonly string[]
}

/** 启动图不可用（404、坏 JSON、格式不对）时的结果。 */
const EMPTY_BOOT: PluginBoot = { revision: null, entries: [], warnings: [] }

/**
 * 把任意值当对象读；不是对象时为 undefined。
 *
 * @param value - 待检查的值。
 * @returns 可按下标读字段的对象。
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

/**
 * 校验启动图里的一行声明；非法字段丢字段，非法行丢整行。
 *
 * @param value - 清单里的行声明。
 * @returns 校验通过的行声明；形状不认识时为 undefined。
 */
function parseRowDef(value: unknown): UiPluginRowDef | undefined {
  const item = asRecord(value)
  if (item === undefined) return undefined
  if (typeof item.id !== 'string' || item.id === '') return undefined
  if (typeof item.slot !== 'string' || !SLOT_NAMES.has(item.slot)) return undefined
  const def: { -readonly [K in keyof UiPluginRowDef]: UiPluginRowDef[K] } = {
    id: item.id,
    slot: item.slot as UiSlot,
  }
  if (typeof item.title === 'string') def.title = item.title
  if (typeof item.order === 'number' && Number.isFinite(item.order)) def.order = item.order
  return def
}

/**
 * 校验启动图里的一个插件条目；`id`、`url` 是必需的，`rows` 必须是数组。
 *
 * 非法的 `inject` 项只丢这一项；非法行只丢这一行，不影响同插件的其余行。
 *
 * @param value - 清单里的条目。
 * @returns 校验通过的条目；形状不认识时为 undefined。
 */
function parseEntry(value: unknown): PluginBootEntry | undefined {
  const item = asRecord(value)
  if (item === undefined) return undefined
  if (typeof item.id !== 'string' || item.id === '') return undefined
  if (typeof item.url !== 'string' || item.url === '') return undefined
  if (!Array.isArray(item.rows)) return undefined
  const rows: UiPluginRowDef[] = []
  for (const raw of item.rows) {
    const row = parseRowDef(raw)
    if (row !== undefined) rows.push(row)
  }
  const inject: string[] = []
  if (Array.isArray(item.inject)) {
    for (const dep of item.inject) {
      if (typeof dep === 'string' && dep !== '') inject.push(dep)
    }
  }
  return { id: item.id, url: item.url, inject, rows }
}

/**
 * 把 `/ui-plugins/boot.json` 的原始 JSON 校验成启动图。
 *
 * 整体形状不认识时回落到空启动图；单个条目不合法只丢该条目，行不合法只丢
 * 该行；重复的插件 id 只保留第一个。函数不改入参、不抛错。
 *
 * @param value - `fetch` 得到的 JSON 值。
 * @returns 可用的启动图。
 */
export function parsePluginBoot(value: unknown): PluginBoot {
  const item = asRecord(value)
  if (item === undefined) return EMPTY_BOOT
  const entries: PluginBootEntry[] = []
  const seen = new Set<string>()
  if (Array.isArray(item.entries)) {
    for (const raw of item.entries) {
      const entry = parseEntry(raw)
      if (entry === undefined || seen.has(entry.id)) continue
      seen.add(entry.id)
      entries.push(entry)
    }
  }
  const warnings: string[] = []
  if (Array.isArray(item.warnings)) {
    for (const warning of item.warnings) {
      if (typeof warning === 'string') warnings.push(warning)
    }
  }
  const revision = typeof item.revision === 'string' ? item.revision : null
  return { revision, entries, warnings }
}

/**
 * 读取宿主合成的启动图；404、坏 JSON 或不认识的形状都当作"没有插件"。
 *
 * 宿主已经因为坏插件写进 `warnings` 的说明转发到控制台，方便定位为什么某个
 * 插件没出现。请求或解析失败不告警：没有插件是合法状态。
 *
 * @param signal - 取消信号；中止后不再发起新请求。
 * @returns 可用的启动图；不可用时为空启动图。
 */
export async function loadPluginBoot(signal?: AbortSignal): Promise<PluginBoot> {
  if (signal?.aborted === true) return EMPTY_BOOT
  try {
    const response = await fetch(BOOT_URL, {
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) return EMPTY_BOOT
    const boot = parsePluginBoot(await response.json())
    for (const warning of boot.warnings) console.warn('[ui-plugins]', warning)
    return boot
  } catch {
    return EMPTY_BOOT
  }
}

/** 插件行渲染函数的签名。 */
export type PluginRenderFunction = (
  props: Record<string, unknown>,
  api: UiPluginApi,
) => ReactNode

/** 插件 `apply()` 返回的渲染表：按行 id 取渲染函数。 */
export interface PluginRenderTable {
  /** 行 id → 渲染函数；缺少某行时该行渲染 `null`。 */
  readonly render: Readonly<Record<string, PluginRenderFunction>>
  /** 插件给的清理函数；本版整页重载为主，不主动调用。 */
  readonly dispose?: () => void
}

/** 惰性组件构造器；默认是 `React.lazy`，测试可替换。 */
export type PluginLazyFactory = (
  load: () => Promise<{ default: ComponentType<any> }>,
) => ComponentType<any>

/** 创建插件运行时的可替换依赖。 */
export interface PluginRuntimeOptions {
  /** 动态 import 注入点；默认按 `url` 做运行时 `import()`。 */
  readonly importModule?: (url: string) => Promise<unknown>
  /** 惰性组件构造器；默认 `React.lazy`。 */
  readonly lazy?: PluginLazyFactory
  /** 告警出口；默认 `console.warn`。 */
  readonly warn?: (message: string, detail?: unknown) => void
}

/** 启动图对应的运行时：行组件与按需加载入口。 */
export interface PluginRuntime {
  /** 插件声明并按启动图顺序排列的行，`component` 首次渲染时才加载插件。 */
  readonly rows: readonly UiRow[]
  /**
   * 确保某个插件已加载并应用；重复调用复用第一次的结果。
   *
   * 依赖先应用。加载失败、`apply()` 抛错或返回形状不对时返回 undefined，并
   * 只告警一次。
   *
   * @param entryId - 启动图里的插件包名。
   * @returns 该插件的渲染表；不可用时为 undefined。
   */
  load(entryId: string): Promise<PluginRenderTable | undefined>
}

/**
 * 默认的动态 import：URL 来自运行时清单，Vite 不应尝试打包它。
 *
 * @param url - 插件客户端模块地址。
 * @returns 模块命名空间。
 */
function defaultImportModule(url: string): Promise<unknown> {
  return import(/* @vite-ignore */ url)
}

/**
 * 从插件模块里取 `apply`：默认导出函数、默认导出对象的 `apply`、具名 `apply`
 * 三种写法都认。
 *
 * @param module - 插件模块命名空间。
 * @returns `apply` 函数；找不到时为 undefined。
 */
function pluginApply(module: unknown): ((api: UiPluginApi) => unknown) | undefined {
  const body = asRecord(module)
  if (body === undefined) return undefined
  const exported = body.default ?? body.apply
  const candidate = typeof exported === 'function'
    ? exported
    : asRecord(exported)?.apply
  return typeof candidate === 'function'
    ? candidate as (api: UiPluginApi) => unknown
    : undefined
}

/**
 * 校验 `apply()` 的返回值；`render` 不是对象时整份不可用，单行不是函数时只丢
 * 该行。
 *
 * @param value - `apply()` 的返回值（可来自 Promise）。
 * @returns 可用的渲染表；形状不认识时为 undefined。
 */
function normalizeRenderTable(value: unknown): PluginRenderTable | undefined {
  const body = asRecord(value)
  if (body === undefined) return undefined
  const render = asRecord(body.render)
  if (render === undefined) return undefined
  const table: Record<string, PluginRenderFunction> = {}
  for (const [rowId, fn] of Object.entries(render)) {
    if (typeof fn === 'function') table[rowId] = fn as PluginRenderFunction
  }
  const dispose = typeof body.dispose === 'function' ? body.dispose as () => void : undefined
  return { render: table, ...(dispose === undefined ? {} : { dispose }) }
}

/**
 * 渲染一行插件内容：取该行的渲染函数，传行属性与宿主 React 绑定。
 *
 * 插件的渲染表不可用、或没有声明这一行时返回 `null` 并调用 `warn`，不抛错——
 * 一个插件坏掉只留空这一行。
 *
 * @param entryId - 行所属插件包名，只用于告警。
 * @param rowId - 启动图里的行 id。
 * @param table - 插件 `apply()` 返回的渲染表；插件未加载成功时为 undefined。
 * @param props - 宿主传给行组件的属性。
 * @param warn - 告警出口；调用方可以去重。
 * @returns 行内容或 `null`。
 */
export function renderPluginRow(
  entryId: string,
  rowId: string,
  table: PluginRenderTable | undefined,
  props: Record<string, unknown>,
  warn: (message: string) => void = (message) => console.warn(message),
): ReactNode {
  if (table === undefined) {
    warn(`[ui-plugins] 插件 ${entryId} 未加载，行 ${rowId} 留空`)
    return null
  }
  const render = table.render[rowId]
  if (typeof render !== 'function') {
    warn(`[ui-plugins] 插件 ${entryId} 没有为行 ${rowId} 提供 render`)
    return null
  }
  return render(props, PLUGIN_API)
}

/**
 * 用启动图建一个插件运行时：行组件惰性加载对应插件模块，`apply()` 按插件 id
 * 缓存，依赖先应用。
 *
 * 每个插件行的 `component` 是惰性组件：行首次渲染时才 `import()` 模块，模块
 * 加载失败或 `apply()` 出错都只告警并渲染 `null`，不会让整页白屏。
 *
 * @param boot - 已校验的启动图。
 * @param options - 可替换的 import、惰性构造器与告警出口，测试用。
 * @returns 行列表与按需加载入口。
 */
export function createPluginRuntime(
  boot: PluginBoot,
  options: PluginRuntimeOptions = {},
): PluginRuntime {
  const importModule = options.importModule ?? defaultImportModule
  const lazy: PluginLazyFactory = options.lazy ?? React.lazy as PluginLazyFactory
  const warn = options.warn ?? ((message: string, detail?: unknown) => console.warn(message, detail))
  const entries = new Map(boot.entries.map((entry) => [entry.id, entry] as const))
  const applied = new Map<string, Promise<PluginRenderTable | undefined>>()
  const warnedRows = new Set<string>()

  /** 同一行只告警一次，避免每次渲染都刷同一条。 */
  function warnRow(message: string): void {
    if (warnedRows.has(message)) return
    warnedRows.add(message)
    warn(message)
  }

  /**
   * 加载并应用一个插件；`seen` 记录本次调用链上已处理的插件，用来防成环。
   *
   * @param entryId - 插件包名。
   * @param seen - 本次依赖链上已进入的插件。
   * @returns 渲染表；不可用时为 undefined。
   */
  async function applyEntry(
    entryId: string,
    seen: Set<string>,
  ): Promise<PluginRenderTable | undefined> {
    const entry = entries.get(entryId)
    if (entry === undefined) {
      warn(`[ui-plugins] 启动图里没有插件 ${entryId}`)
      return undefined
    }
    seen.add(entryId)
    for (const depId of entry.inject) {
      // 成环时依赖边直接跳过；宿主本应已剔除成环插件，这里只是别卡死。
      if (seen.has(depId)) continue
      const dep = await loadWithin(depId, seen)
      if (dep === undefined) {
        warn(`[ui-plugins] 插件 ${entryId} 的依赖 ${depId} 不可用，整行留空`)
        return undefined
      }
    }
    let module: unknown
    try {
      module = await importModule(entry.url)
    } catch (error) {
      warn(`[ui-plugins] 插件 ${entryId} 加载失败`, error)
      return undefined
    }
    const apply = pluginApply(module)
    if (apply === undefined) {
      warn(`[ui-plugins] 插件 ${entryId} 没有 apply 导出`)
      return undefined
    }
    try {
      const table = normalizeRenderTable(await apply(PLUGIN_API))
      if (table === undefined) {
        warn(`[ui-plugins] 插件 ${entryId} 的 apply 没有返回 render 表`)
        return undefined
      }
      return table
    } catch (error) {
      warn(`[ui-plugins] 插件 ${entryId} 的 apply 出错`, error)
      return undefined
    }
  }

  /**
   * 加载并应用一个插件，命中缓存时直接复用。
   *
   * @param entryId - 插件包名。
   * @param seen - 本次依赖链上已进入的插件。
   * @returns 渲染表；不可用时为 undefined。
   */
  function loadWithin(
    entryId: string,
    seen: Set<string>,
  ): Promise<PluginRenderTable | undefined> {
    if (seen.has(entryId)) return Promise.resolve(undefined)
    const cached = applied.get(entryId)
    if (cached !== undefined) return cached
    const pending = applyEntry(entryId, seen)
    applied.set(entryId, pending)
    return pending
  }

  /** 把启动图里的行声明变成惰性组件行。 */
  const rows: UiRow[] = []
  for (const entry of boot.entries) {
    for (const def of entry.rows) {
      const component = lazy(async () => {
        const table = await loadWithin(entry.id, new Set())
        return {
          default: (props: Record<string, unknown>): ReactNode =>
            renderPluginRow(entry.id, def.id, table, props, warnRow),
        }
      })
      rows.push({
        id: def.id,
        slot: def.slot,
        component,
        ...(def.title === undefined ? {} : { title: def.title }),
        ...(def.order === undefined ? {} : { order: def.order }),
      })
    }
  }

  return { rows, load: (entryId) => loadWithin(entryId, new Set()) }
}

/**
 * 把插件行合并进默认行：同 id 覆盖内建行（组件、标题、排序、slot 都换成插件
 * 的），新 id 追加到末尾。
 *
 * 覆盖保持内建行的位置，这样 `order` 相等时仍沿用默认顺序；函数不改入参。
 *
 * @param defaults - 内建默认行。
 * @param pluginRows - 插件运行时产出的行，按启动图顺序排列。
 * @returns 合并后的行数组，可直接交给 `resolveRows()` 分组排序。
 */
export function mergePluginRows(
  defaults: readonly UiRow[],
  pluginRows: readonly UiRow[],
): UiRow[] {
  const rows: UiRow[] = defaults.map((row) => ({ ...row }))
  for (const def of pluginRows) {
    const row: UiRow = { ...def }
    const index = rows.findIndex((entry) => entry.id === def.id)
    if (index < 0) rows.push(row)
    else rows[index] = row
  }
  return rows
}

/** 浏览器 `EventSource` 中本模块用到的部分，便于测试注入替身。 */
export interface PluginEventSource {
  /** 订阅 SSE 事件。 */
  addEventListener(
    type: string,
    listener: (event: { data: string }) => void,
  ): void
  /** 断开连接。 */
  close(): void
}

/** `watchPluginRevision()` 的可替换依赖。 */
export interface PluginRevisionWatchOptions {
  /** revision 变化后的动作；默认整页 `location.reload()`。 */
  readonly reload?: () => void
  /** 打开 SSE 连接；默认用 `new EventSource(url)`，环境没有时返回 undefined。 */
  readonly openEvents?: (url: string) => PluginEventSource | undefined
}

/**
 * 打开默认的 revision 推送连接；浏览器没有 `EventSource` 时静默放弃。
 *
 * @param url - SSE 端点。
 * @returns 连接；不可用时为 undefined。
 */
function openDefaultEvents(url: string): PluginEventSource | undefined {
  if (typeof EventSource === 'undefined') return undefined
  return new EventSource(url)
}

/**
 * 监听启动图 revision：收到与当前不同的 revision 就重载页面。
 *
 * 这一版不做原地热替换，整页重载让新启动图与插件模块一起重新加载。推送内容
 * 解析不了、与当前 revision 相同、或环境没有 `EventSource` 时静默忽略；同一
 * 页面最多触发一次重载。
 *
 * @param revision - 当前启动图的 revision；启动图不可用时为 null。
 * @param options - 可替换的 reload 与 SSE 连接，测试用。
 * @returns 断开监听的函数。
 */
export function watchPluginRevision(
  revision: string | null,
  options: PluginRevisionWatchOptions = {},
): () => void {
  const reload = options.reload ?? ((): void => {
    if (typeof location !== 'undefined') location.reload()
  })
  let source: PluginEventSource | undefined
  try {
    source = (options.openEvents ?? openDefaultEvents)(EVENTS_URL)
  } catch {
    source = undefined
  }
  if (source === undefined) return () => {}
  let reloaded = false
  source.addEventListener('message', (event) => {
    if (reloaded) return
    let value: unknown
    try {
      value = JSON.parse(event.data)
    } catch {
      return
    }
    const next = asRecord(value)?.revision
    if (typeof next !== 'string' || next === '' || next === revision) return
    reloaded = true
    reload()
  })
  return () => source?.close()
}
