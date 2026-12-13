/**
 * 浏览器侧 UI 插件运行时：宿主把各插件包清单合成为启动图
 * （`/ui-plugins/boot.json`），本模块校验启动图、把插件的行做成按需加载的
 * React 组件，并在插件制品（`entry.rev`）变化时原地热替换——整页重载只在
 * 宿主 release 变化或热替换失败时兜底。
 *
 * 每个插件对应一个 Cordis fiber：插件模块在行首次渲染时才 `import()`，同一
 * `id@rev` 的 `apply()` 只调一次；替换/移除时 `await fiber.dispose()` 级联
 * 卸载插件注册的服务、effect 与样式，不需要宿主手工维护注册表。
 *
 * 插件不自己 `import React`，而是从宿主拿 `api`：`React` / `h` / `Fragment`、
 * 固定模块表 `modules`、Cordis `ctx`，以及代理到 ctx 的 `provide` / `get` /
 * `effect`。任何一步失败都只告警并让该行渲染 `null`，不影响其余行。
 *
 * @module @new-harness/client-ui-plugin-host
 */
import * as React from 'react'
import type { ComponentType, ReactNode } from 'react'
import * as ReactDOM from 'react-dom'
import * as ReactDOMClient from 'react-dom/client'
import { Context } from 'cordis'
import type { Fiber } from 'cordis'

/** 插件行允许的挂载点；dock 是宿主把它做成会话条常驻入口的声明。 */
export type UiPluginSlot = 'stage' | 'overlay' | 'inspector' | 'dock'

/**
 * 插件运行时产出的一行。
 *
 * slot 由插件清单声明，component 是惰性组件，首次渲染时才加载插件模块；
 * `title`/`order` 供宿主排序与展示。
 */
export interface UiPluginRow {
  /** slot 内唯一的行标识。 */
  readonly id: string
  /** 行所属挂载点。 */
  readonly slot: UiPluginSlot
  /** 行组件；首次渲染时才 `import()` 插件。 */
  readonly component: ComponentType<any>
  /** 人类可读的名字。 */
  readonly title?: string
  /** 同 slot 内的排序值，缺省为 0。 */
  readonly order?: number
}
/** 启动图端点的位置。 */
const BOOT_URL = '/ui-plugins/boot.json'

/** revision 变更推送端点的位置。 */
const EVENTS_URL = '/ui-plugins/events'

/** 合法挂载点，用于运行时校验插件声明。 */
const SLOT_NAMES: ReadonlySet<string> = new Set<UiPluginSlot>(['stage', 'overlay', 'inspector', 'dock'])

/**
 * 固定模块表：插件不允许自己打包 React，只能从宿主这里取。
 *
 * 插件清单里的 `external` 声明要用的模块名必须在这张表里，否则该插件不应用。
 */
const PLUGIN_MODULES: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ['react', React],
  ['react-dom', ReactDOM],
  ['react-dom/client', ReactDOMClient],
])

/** 固定模块表的只读视图，交给插件的 `api.modules`。 */
export interface UiPluginModules {
  /** 模块表里是否有这个模块名。 */
  has(name: string): boolean
  /** 取模块；没有时为 undefined。 */
  get(name: string): unknown
}

/**
 * 传给插件 `apply` 与行 `render` 的宿主绑定。
 *
 * 插件用这份绑定建元素、读 hooks、声明依赖的服务；服务与 effect 都挂在插件
 * 自己的 Cordis fiber 上，插件被替换/移除时由 Cordis 级联卸载。
 */
export interface UiPluginApi {
  /** 宿主 React 命名空间。 */
  readonly React: typeof React
  /** `React.createElement` 的简写。 */
  readonly h: typeof React.createElement
  /** `React.Fragment` 的简写。 */
  readonly Fragment: typeof React.Fragment
  /** 固定模块表：`react` / `react-dom` / `react-dom/client`。 */
  readonly modules: UiPluginModules
  /** 该插件所在的 Cordis Context；服务依赖可自行 `ctx.inject([...], cb)`。 */
  readonly ctx: Context
  /** 注册一个服务（代理到 `ctx.provide`，fiber 卸载时自动撤回）。 */
  provide(name: string, value: unknown): void
  /** 读一个服务（代理到 `ctx.get`）。 */
  get(name: string): unknown
  /** 注册一个 effect（代理到 `ctx.effect`，fiber 卸载时自动执行 cleanup）。 */
  effect(execute: () => () => void): () => void
}

/** 启动图里的一行声明；组件由插件 `apply()` 返回的 `render` 表提供。 */
export interface UiPluginRowDef {
  /** slot 内唯一的行标识；与内建行同 id 时覆盖它。 */
  readonly id: string
  /** 行所属挂载点，以清单声明为准。 */
  readonly slot: UiPluginSlot
  /** 人类可读的名字，只用于说明与调试。 */
  readonly title?: string
  /** 同 slot 内的排序值，缺省为 0。 */
  readonly order?: number
}

/** 宿主发布身份：version 变化视为不兼容发布，需要整页重载。 */
export interface PluginBootRelease {
  /** 宿主版本号。 */
  readonly version: string
  /** 宿主 git commit；拿不到时为 null。 */
  readonly commit: string | null
}

/** 启动图里的一个插件：包名、制品版本、依赖、行与外部模块声明。 */
export interface PluginBootEntry {
  /** 插件包名，同时是 `apply()` 结果、`inject` 依赖与服务归属的键。 */
  readonly id: string
  /** 插件客户端模块地址，形如 `/ui-plugins/<dir>/client.js`。 */
  readonly url: string
  /** 需要在当前插件之前应用的其他插件包名。 */
  readonly inject: readonly string[]
  /** 插件声明的行；可以为空。 */
  readonly rows: readonly UiPluginRowDef[]
  /** 插件制品版本；清单内容变化时变，缺省为空串。 */
  readonly rev: string
  /** 需要从固定模块表取的模块名；缺省为空数组。 */
  readonly external: readonly string[]
  /** 插件目录下的样式表路径（相对 `client.js` 所在目录）；缺省为空数组。 */
  readonly styles: readonly string[]
}

/** 宿主合成的启动图。 */
export interface PluginBoot {
  /** 宿主发布身份；不可用时为 null（老宿主）。 */
  readonly release: PluginBootRelease | null
  /** 合成图内容的稳定指纹；不可用时为 null。 */
  readonly revision: string | null
  /** 已按依赖拓扑排序的插件条目。 */
  readonly entries: readonly PluginBootEntry[]
  /** 宿主丢弃某些插件/行时给出的说明，仅供日志。 */
  readonly warnings: readonly string[]
}

/** 启动图不可用（404、坏 JSON、格式不对）时的结果。 */
const EMPTY_BOOT: PluginBoot = {
  release: null,
  revision: null,
  entries: [],
  warnings: [],
}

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
 * 读一个字符串数组，只保留非空字符串项。
 *
 * @param value - 待检查的值。
 * @returns 合法字符串数组；形状不对时为空数组。
 */
function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const list: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item !== '') list.push(item)
  }
  return list
}

/**
 * 校验宿主发布身份。
 *
 * @param value - 清单里的 `release`。
 * @returns 发布身份；缺 version 时为 null。
 */
function parseRelease(value: unknown): PluginBootRelease | null {
  const item = asRecord(value)
  if (item === undefined) return null
  if (typeof item.version !== 'string' || item.version === '') return null
  const commit = typeof item.commit === 'string' ? item.commit : null
  return { version: item.version, commit }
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
    slot: item.slot as UiPluginSlot,
  }
  if (typeof item.title === 'string') def.title = item.title
  if (typeof item.order === 'number' && Number.isFinite(item.order)) def.order = item.order
  return def
}

/**
 * 校验启动图里的一个插件条目；`id`、`url` 是必需的，`rows` 必须是数组。
 *
 * 非法的 `inject` / `external` / `styles` 项只丢这一项；非法行只丢这一行，
 * 不影响同插件的其余行。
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
  const rev = typeof item.rev === 'string' ? item.rev : ''
  return {
    id: item.id,
    url: item.url,
    inject: parseStringArray(item.inject),
    rows,
    rev,
    external: parseStringArray(item.external),
    styles: parseStringArray(item.styles),
  }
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
  return { release: parseRelease(item.release), revision, entries, warnings }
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

/** 一个已应用的插件实例：渲染表、清理函数，以及当初交给它的宿主绑定。 */
export interface PluginInstance {
  /** 行 id → 渲染函数；缺少某行时该行渲染 `null`。 */
  readonly render: Readonly<Record<string, PluginRenderFunction>>
  /** 插件给的清理函数；宿主把它注册成 fiber 上的 effect，卸载时级联执行。 */
  readonly dispose?: () => void
  /** 该插件 `apply()` 拿到的宿主绑定，行 `render` 的第二参数也是它。 */
  readonly api: UiPluginApi
}

/** 注入插件样式；返回的函数负责删掉注入的 `<link>`。 */
export type PluginStyleAttacher = (entry: PluginBootEntry) => () => void

/** 创建插件运行时的可替换依赖。 */
export interface PluginRuntimeOptions {
  /** 动态 import 注入点；默认按带 `?rev=` 的 `url` 做运行时 `import()`。 */
  readonly load?: (url: string) => Promise<unknown>
  /** 热替换失败或 release 变化时的兜底动作；默认整页 `location.reload()`。 */
  readonly reload?: () => void
  /** 固定模块表；默认 `react` / `react-dom` / `react-dom/client`。 */
  readonly table?: ReadonlyMap<string, unknown>
  /** 注入插件样式；默认往 `document.head` 加带 `data-ui-plugin` 的 link。 */
  readonly attachStyle?: PluginStyleAttacher
  /** 告警出口；默认 `console.warn`。 */
  readonly warn?: (message: string, detail?: unknown) => void
}

/** 启动图对应的运行时：可订阅的行、热替换入口与清理。 */
export interface PluginRuntime {
  /** 当前启动图对应的行；每次 sync 后重新读取。 */
  rows(): readonly UiPluginRow[]
  /**
   * 确保某个插件已加载并应用；重复调用复用同一实例。
   *
   * 行组件首次渲染时内部会调用它，测试或预加载也可以直接用。
   *
   * @param entryId - 启动图里的插件包名。
   * @returns 插件实例；不可用时为 undefined。
   */
  load(entryId: string): Promise<PluginInstance | undefined>
  /**
   * 按新启动图热替换：新增行、替换制品变化的插件、移除消失的插件。
   *
   * release 与当前不同（或替换过程中出现意外错误）时调用 `reload` 兜底，
   * 不做不兼容的热切换。
   *
   * @param next - 重新拉到的启动图。
   */
  sync(next: PluginBoot): Promise<void>
  /**
   * 订阅行变化（sync 完成后触发）。
   *
   * @param listener - 行集合变化后的回调。
   * @returns 取消订阅函数。
   */
  subscribe(listener: () => void): () => void
  /** 移除全部插件行；逐个 `await fiber.dispose()`，服务/effect/样式级联卸载。 */
  dispose(): Promise<void>
}

/** 默认的动态 import：URL 来自运行时清单，Vite 不应尝试打包它。 */
function defaultImportModule(url: string): Promise<unknown> {
  return import(/* @vite-ignore */ url)
}

/** 默认兜底：整页重载；不在浏览器里时什么也不做。 */
function defaultReload(): void {
  if (typeof location !== 'undefined') location.reload()
}

/**
 * 默认样式注入：给每个样式路径加带 rev 的 `<link data-ui-plugin>`，返回删除函数。
 *
 * 没有 `document` 的环境（测试/SSR）直接跳过。
 *
 * @param entry - 要注入样式的插件。
 * @returns 删除已注入 link 的函数。
 */
function attachDefaultStyles(entry: PluginBootEntry): () => void {
  if (typeof document === 'undefined' || entry.styles.length === 0) return () => {}
  const links: HTMLLinkElement[] = []
  for (const style of entry.styles) {
    const href = new URL(style, new URL(entry.url, location.href))
    if (entry.rev !== '') href.searchParams.set('rev', entry.rev)
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = href.href
    link.setAttribute('data-ui-plugin', entry.id)
    document.head.append(link)
    links.push(link)
  }
  return () => {
    for (const link of links) link.remove()
  }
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
 * @param api - 交给该插件的宿主绑定。
 * @returns 可用的插件实例；形状不认识时为 undefined。
 */
function normalizeInstance(value: unknown, api: UiPluginApi): PluginInstance | undefined {
  const body = asRecord(value)
  if (body === undefined) return undefined
  const render = asRecord(body.render)
  if (render === undefined) return undefined
  const table: Record<string, PluginRenderFunction> = {}
  for (const [rowId, fn] of Object.entries(render)) {
    if (typeof fn === 'function') table[rowId] = fn as PluginRenderFunction
  }
  const dispose = typeof body.dispose === 'function' ? body.dispose as () => void : undefined
  return { render: table, api, ...(dispose === undefined ? {} : { dispose }) }
}

/**
 * 渲染一行插件内容：取该行的渲染函数，传行属性与插件自己的宿主绑定。
 *
 * 插件实例不可用、或没有声明这一行时返回 `null` 并调用 `warn`，不抛错——一个
 * 插件坏掉只留空这一行。
 *
 * @param entryId - 行所属插件包名，只用于告警。
 * @param rowId - 启动图里的行 id。
 * @param instance - 插件实例；插件未加载成功时为 undefined。
 * @param props - 宿主传给行组件的属性。
 * @param warn - 告警出口；调用方可以去重。
 * @returns 行内容或 `null`。
 */
export function renderPluginRow(
  entryId: string,
  rowId: string,
  instance: PluginInstance | undefined,
  props: Record<string, unknown>,
  warn: (message: string) => void = (message) => console.warn(message),
): ReactNode {
  if (instance === undefined) {
    warn(`[ui-plugins] 插件 ${entryId} 未加载，行 ${rowId} 留空`)
    return null
  }
  const render = instance.render[rowId]
  if (typeof render !== 'function') {
    warn(`[ui-plugins] 插件 ${entryId} 没有为行 ${rowId} 提供 render`)
    return null
  }
  return render(props, instance.api)
}

/**
 * 是否同一发布身份：同为 null 视为相同，否则 version 与 commit 都相同才算。
 *
 * @param left - 当前发布身份。
 * @param right - 新启动图的发布身份。
 * @returns 相同为 true。
 */
function sameRelease(left: PluginBootRelease | null, right: PluginBootRelease | null): boolean {
  if (left === null || right === null) return left === right
  return left.version === right.version && left.commit === right.commit
}

/**
 * 两份行声明是否一致（id / slot / title / order 全等）。
 *
 * @param left - 旧行声明。
 * @param right - 新行声明。
 * @returns 一致为 true。
 */
function sameRows(left: readonly UiPluginRowDef[], right: readonly UiPluginRowDef[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined || b === undefined) return false
    if (a.id !== b.id || a.slot !== b.slot || a.title !== b.title || a.order !== b.order) return false
  }
  return true
}

/** 运行时内部记录的已应用插件：一个 fiber 承载它的服务、effect 与样式。 */
interface AppliedPlugin {
  /** 应用时的条目（含 rev）。 */
  readonly entry: PluginBootEntry
  /** 插件实例（渲染表与宿主绑定）。 */
  readonly instance: PluginInstance
  /** 承载该插件的 Cordis fiber；dispose 会级联卸载服务、effect 与样式。 */
  readonly fiber: Fiber
}

/**
 * 用启动图建一个可热替换的插件运行时。
 *
 * 初始化只排行（惰性组件），不加载任何插件模块；插件被替换或首次渲染时才
 * 真正 `import()`。`sync()` 负责 diff——新增注册行、同 id 制品变化则先
 * dispose 旧实例再应用新实例、消失的插件移除行并注销服务与样式。
 *
 * @param boot - 已校验的初始启动图。
 * @param options - 可替换的模块加载、reload、模块表、样式注入与告警出口。
 * @returns 行、热替换与订阅入口。
 */
export function createPluginRuntime(
  boot: PluginBoot,
  options: PluginRuntimeOptions = {},
): PluginRuntime {
  const loadModule = options.load ?? defaultImportModule
  const reload = options.reload ?? defaultReload
  const modules = options.table ?? PLUGIN_MODULES
  const attachStyle = options.attachStyle ?? attachDefaultStyles
  const warn = options.warn ?? ((message: string, detail?: unknown) => console.warn(message, detail))
  const lazy = React.lazy as (load: () => Promise<{ default: ComponentType<any> }>) => ComponentType<any>

  let current = boot
  let entries = new Map(boot.entries.map((entry) => [entry.id, entry] as const))
  /** 全部插件 fiber 的根 Context；运行时被 dispose 后不再使用。 */
  const root = new Context()
  const rowGroups = new Map<string, UiPluginRow[]>()
  const applied = new Map<string, AppliedPlugin>()
  const loading = new Map<string, Promise<PluginInstance | undefined>>()
  const moduleCache = new Map<string, Promise<unknown>>()
  const listeners = new Set<() => void>()
  const warned = new Set<string>()
  let disposed = false

  /**
   * 同一个告警只发一次（用于外部模块缺失、缺 render 这类会反复触发的路径）。
   *
   * @param key - 去重键。
   * @param message - 告警内容。
   * @param detail - 附加错误对象，只用于日志。
   */
  function warnOnce(key: string, message: string, detail?: unknown): void {
    if (warned.has(key)) return
    warned.add(key)
    warn(message, detail)
  }

  /**
   * 模块缓存键：插件包名 + 制品版本。
   *
   * @param entry - 插件条目。
   * @returns 缓存键。
   */
  function moduleKey(entry: PluginBootEntry): string {
    return `${entry.id}@${entry.rev}`
  }

  /**
   * 插件入口地址加 `?rev=<rev>`，让浏览器和 HTTP 缓存都按制品版本取。
   *
   * @param entry - 插件条目。
   * @returns 带 rev 的 URL。
   */
  function moduleUrl(entry: PluginBootEntry): string {
    const separator = entry.url.includes('?') ? '&' : '?'
    return `${entry.url}${separator}rev=${encodeURIComponent(entry.rev)}`
  }

  /**
   * 加载（并按 `id@rev` 缓存）插件模块。
   *
   * @param entry - 插件条目。
   * @returns 模块命名空间。
   */
  function loadPluginModule(entry: PluginBootEntry): Promise<unknown> {
    const key = moduleKey(entry)
    let pending = moduleCache.get(key)
    if (pending === undefined) {
      pending = loadModule(moduleUrl(entry))
      moduleCache.set(key, pending)
    }
    return pending
  }

  /**
   * 造一份只属于某个插件 fiber 的宿主绑定。
   *
   * 行 render 与 `apply()` 拿到的是同一个对象；`provide` / `get` / `effect`
   * 全部代理到该 fiber 的 Cordis Context，卸载时由 Cordis 级联撤回与执行。
   *
   * @param ctx - 插件的 Cordis Context（属于它自己的 fiber）。
   * @returns 宿主绑定。
   */
  function createApi(ctx: Context): UiPluginApi {
    return {
      React,
      h: React.createElement,
      Fragment: React.Fragment,
      modules: {
        has: (name) => modules.has(name),
        get: (name) => modules.get(name),
      },
      ctx,
      provide: (name, value) => {
        ctx.provide(name, value)
      },
      get: (name) => ctx.get(name),
      effect: (execute) => ctx.effect(execute) as unknown as () => void,
    }
  }

  /**
   * 卸载一个已应用插件：`await fiber.dispose()` 让 Cordis 级联执行 effect、
   * 撤回服务、删掉样式（样式也挂在 fiber 的 effect 上）。
   *
   * @param entryId - 插件包名。
   */
  async function removeApplied(entryId: string): Promise<void> {
    const record = applied.get(entryId)
    if (record === undefined) return
    applied.delete(entryId)
    moduleCache.delete(moduleKey(record.entry))
    loading.delete(moduleKey(record.entry))
    try {
      await record.fiber.dispose()
    } catch (error) {
      warn(`[ui-plugins] 插件 ${entryId} 卸载出错`, error)
    }
  }

  /**
   * 在 Cordis fiber 里应用一个插件：校验 external、应用 inject 依赖、加载模块
   * 并调插件的 apply()。
   *
   * 插件 apply 抛错只会让这个 fiber 失败并返回 undefined；成功时把实例与 fiber
   * 登记进 `applied`。插件的清理函数与样式都注册成 fiber 的 effect，卸载时由
   * Cordis 级联执行。
   *
   * @param entry - 要应用的插件。
   * @param seen - 本次依赖链上已进入的插件，用来防成环。
   * @returns 插件实例；不可用时为 undefined。
   */
  async function applyEntry(
    entry: PluginBootEntry,
    seen: Set<string>,
  ): Promise<PluginInstance | undefined> {
    seen.add(entry.id)
    const missing = entry.external.find((name) => !modules.has(name))
    if (missing !== undefined) {
      warnOnce(
        `${moduleKey(entry)}:external`,
        `[ui-plugins] 插件 ${entry.id} 需要模块 ${missing}，固定模块表里没有，跳过该插件`,
      )
      return undefined
    }
    for (const depId of entry.inject) {
      // 成环时依赖边直接跳过；宿主本应已剔除成环插件，这里只是别卡死。
      if (seen.has(depId)) continue
      const depEntry = entries.get(depId)
      if (depEntry === undefined) {
        warn(`[ui-plugins] 插件 ${entry.id} 的依赖 ${depId} 不在启动图里，跳过该插件`)
        return undefined
      }
      const dep = await ensure(depEntry, seen)
      if (dep === undefined) {
        warn(`[ui-plugins] 插件 ${entry.id} 的依赖 ${depId} 未应用，跳过该插件`)
        return undefined
      }
    }
    let module: unknown
    try {
      module = await loadPluginModule(entry)
    } catch (error) {
      moduleCache.delete(moduleKey(entry))
      warn(`[ui-plugins] 插件 ${entry.id} 加载失败`, error)
      return undefined
    }
    const apply = pluginApply(module)
    if (apply === undefined) {
      warn(`[ui-plugins] 插件 ${entry.id} 没有 apply 导出`)
      return undefined
    }

    let instance: PluginInstance | undefined
    let failure: unknown
    const fiber = root.use({
      name: entry.id,
      apply: async (ctx) => {
        const api = createApi(ctx)
        const value = await apply(api)
        const normalized = normalizeInstance(value, api)
        if (normalized === undefined) return
        const dispose = normalized.dispose
        if (dispose !== undefined) {
          // 插件自己的清理函数也挂到 fiber 上，由 Cordis 级联执行。
          ctx.effect(() => dispose)
        }
        ctx.effect(() => {
          try {
            return attachStyle(entry)
          } catch (error) {
            warn(`[ui-plugins] 插件 ${entry.id} 的样式注入出错`, error)
            return () => {}
          }
        })
        instance = normalized
      },
    })
    try {
      await fiber
    } catch (error) {
      failure = error
    }
    if (instance === undefined) {
      if (failure === undefined) {
        warnOnce(
          `${moduleKey(entry)}:apply`,
          `[ui-plugins] 插件 ${entry.id} 的 apply 没有返回 render 表`,
        )
      } else {
        warnOnce(`${moduleKey(entry)}:apply`, `[ui-plugins] 插件 ${entry.id} 应用失败`, failure)
      }
      await fiber.dispose().catch(() => {})
      return undefined
    }
    // 加载期间插件可能已被替换/移除：过期的 fiber 直接卸载，不覆盖新实例。
    if (disposed || entries.get(entry.id)?.rev !== entry.rev) {
      await fiber.dispose().catch(() => {})
      return undefined
    }
    applied.set(entry.id, { entry, instance, fiber })
    return instance
  }

  /**
   * 确保某个插件已应用；同 `id@rev` 并发调用共享同一个 Promise。
   *
   * @param entry - 要应用的插件。
   * @param seen - 本次依赖链上已进入的插件。
   * @returns 插件实例；不可用时为 undefined。
   */
  async function ensure(
    entry: PluginBootEntry,
    seen: Set<string> = new Set<string>(),
  ): Promise<PluginInstance | undefined> {
    if (disposed) return undefined
    const existing = applied.get(entry.id)
    if (existing !== undefined && existing.entry.rev === entry.rev) return existing.instance
    if (seen.has(entry.id)) return undefined
    const key = moduleKey(entry)
    const pending = loading.get(key)
    if (pending !== undefined) return pending
    const promise = applyEntry(entry, seen)
    loading.set(key, promise)
    const clear = (): void => {
      if (loading.get(key) === promise) loading.delete(key)
    }
    void promise.then(clear, clear)
    return promise
  }

  /**
   * 把一个插件声明的行包成惰性组件。
   *
   * @param entry - 行所属插件。
   * @returns 行数组，组件首次渲染时才加载插件。
   */
  function buildGroup(entry: PluginBootEntry): UiPluginRow[] {
    return entry.rows.map((def) => {
      const component = lazy(async () => {
        const instance = await ensure(entry)
        return {
          default: (props: Record<string, unknown>): ReactNode =>
            renderPluginRow(entry.id, def.id, instance, props, warnRow),
        }
      })
      return {
        id: def.id,
        slot: def.slot,
        component,
        ...(def.title === undefined ? {} : { title: def.title }),
        ...(def.order === undefined ? {} : { order: def.order }),
      }
    })
  }

  /**
   * 行渲染告警去重：同一个插件行的缺失说明只刷一次。
   *
   * @param message - 告警内容。
   */
  function warnRow(message: string): void {
    warnOnce(`row:${message}`, message)
  }

  /** 行集合变化后通知订阅者。 */
  function notify(): void {
    for (const listener of [...listeners]) listener()
  }

  for (const entry of boot.entries) rowGroups.set(entry.id, buildGroup(entry))

  return {
    rows: () => {
      const list: UiPluginRow[] = []
      for (const entry of current.entries) {
        const group = rowGroups.get(entry.id)
        if (group !== undefined) list.push(...group)
      }
      return list
    },
    load: async (entryId) => {
      if (disposed) return undefined
      const entry = entries.get(entryId)
      if (entry === undefined) {
        warn(`[ui-plugins] 启动图里没有插件 ${entryId}`)
        return undefined
      }
      return ensure(entry)
    },
    sync: async (next) => {
      if (disposed) return
      if (!sameRelease(current.release, next.release)) {
        reload()
        return
      }
      try {
        const nextEntries = new Map(next.entries.map((entry) => [entry.id, entry] as const))
        const replaced: PluginBootEntry[] = []
        const removals: string[] = []
        for (const [id, old] of entries) {
          const target = nextEntries.get(id)
          if (target !== undefined && target.rev === old.rev && sameRows(target.rows, old.rows)) {
            continue
          }
          if (target !== undefined) replaced.push(target)
          removals.push(id)
        }
        // 先逐个 await 旧 fiber 的级联卸载，再注册/应用新制品。
        for (const id of removals) {
          await removeApplied(id)
          rowGroups.delete(id)
        }
        entries = nextEntries
        current = next
        for (const entry of next.entries) {
          if (!rowGroups.has(entry.id)) rowGroups.set(entry.id, buildGroup(entry))
        }
        for (const entry of replaced) await ensure(entry)
        notify()
      } catch (error) {
        warn('[ui-plugins] 热替换失败，整页重载', error)
        reload()
      }
    },
    subscribe: (listener) => {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose: async () => {
      if (disposed) return
      disposed = true
      for (const id of [...applied.keys()]) await removeApplied(id)
      rowGroups.clear()
      loading.clear()
      moduleCache.clear()
      listeners.clear()
    },
  }
}

/**
 * 把插件行合并进默认行：同 id 覆盖内建行（组件、标题、排序、slot 都换成插件
 * 的），新 id 追加到末尾。
 *
 * 覆盖保持内建行的位置，这样 `order` 相等时仍沿用默认顺序；函数不改入参。
 *
 * @param defaults - 内建默认行。
 * @param pluginRows - 插件运行时产出的行，按启动图顺序排列。
 * @returns 合并后的行数组，可按 slot 分组排序。
 */
export function mergePluginRows(
  defaults: readonly UiPluginRow[],
  pluginRows: readonly UiPluginRow[],
): UiPluginRow[] {
  const rows: UiPluginRow[] = defaults.map((row) => ({ ...row }))
  for (const def of pluginRows) {
    const row: UiPluginRow = { ...def }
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
  /** revision 变化后的动作；默认整页重载。 */
  readonly onChange?: (revision: string) => void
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
 * 监听启动图 revision：收到与当前不同的 revision 就调 `onChange`。
 *
 * 热替换时页面不重载，`onChange` 拿到新 revision 后由调用方拉新启动图并
 * `sync()`；默认动作是整页重载。推送内容解析不了、与当前 revision 相同、
 * 或环境没有 `EventSource` 时静默忽略。
 *
 * @param revision - 当前启动图的 revision；启动图不可用时为 null。
 * @param options - 可替换的 onChange 与 SSE 连接，测试用。
 * @returns 断开监听的函数。
 */
export function watchPluginRevision(
  revision: string | null,
  options: PluginRevisionWatchOptions = {},
): () => void {
  const onChange = options.onChange ?? (() => { defaultReload() })
  let source: PluginEventSource | undefined
  try {
    source = (options.openEvents ?? openDefaultEvents)(EVENTS_URL)
  } catch {
    source = undefined
  }
  if (source === undefined) return () => {}
  let known = revision
  source.addEventListener('message', (event) => {
    let value: unknown
    try {
      value = JSON.parse(event.data)
    } catch {
      return
    }
    const next = asRecord(value)?.revision
    if (typeof next !== 'string' || next === '' || next === known) return
    known = next
    onChange(next)
  })
  return () => source?.close()
}

