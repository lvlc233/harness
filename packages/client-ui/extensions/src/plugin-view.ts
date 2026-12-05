/**
 * 插件页的展示模型与纯函数。
 *
 * 数据由 `ExtensionsView` 从 core 数据层（`listPlugins()` 等）取得后映射成本文件
 * 的形状；这里不请求、不缓存、不补默认值。这样展示层与组件测试都不依赖网络。
 *
 * @module @new-harness/client-ui-extensions/plugin-view
 */

/** 插件来源：带 `plugin.json` 的包目录，或旧的裸 `.mjs` 文件。 */
export type PluginKind = 'package' | 'legacy'

/** 加载状态；`blocked` 表示依赖不满足而没有执行。 */
export type PluginStatus = 'loaded' | 'failed' | 'disabled' | 'blocked'

/** 清单声明的工具/服务权限；只是安装期比对用的声明，不是安全边界。 */
export interface PluginPermissionDeclaration {
  /** 清单 `permissions.tools` 声明的工具名。 */
  readonly tools: readonly string[]
  /** 清单 `permissions.services` 声明的服务名；旧行没有时省略。 */
  readonly services?: readonly string[]
}

/**
 * 插件卡片的一行。可选字段表示后端没有报告，UI 不补造。
 */
export interface PluginViewRow {
  /** 插件名（等于目录名）。 */
  readonly name: string
  /** 清单版本。 */
  readonly version?: string
  /** 加载状态。 */
  readonly status?: PluginStatus
  /** 加载/依赖/权限失败的原因。 */
  readonly error?: string
  /** 来源。 */
  readonly kind?: PluginKind
  /** 清单描述。 */
  readonly description?: string
  /** 依赖声明（name → 版本范围）。 */
  readonly dependencies?: Readonly<Record<string, string>>
  /** 清单的工具/服务权限声明；后端未上报时省略。 */
  readonly permissions?: PluginPermissionDeclaration
  /** 已安装工件的内容哈希；dev/legacy 省略。 */
  readonly contentHash?: string
  /** 来源：经事务安装进锁文件，或手工放置的 dev 副本/legacy 文件。 */
  readonly source?: 'installed' | 'dev'
}

/**
 * 状态的中文标签；未知状态原样显示，不假装已加载。
 * @param status - 加载状态。
 * @returns 标签。
 */
export function pluginStatusLabel(status: PluginStatus | undefined): string {
  if (status === 'loaded') return '已加载'
  if (status === 'failed') return '加载失败'
  if (status === 'disabled') return '已禁用'
  if (status === 'blocked') return '依赖阻塞'
  return '状态未知'
}

/**
 * 来源的中文标签。
 * @param kind - 来源。
 * @returns 标签。
 */
export function pluginKindLabel(kind: PluginKind | undefined): string {
  if (kind === 'package') return '包'
  if (kind === 'legacy') return '旧裸文件'
  return '来源未知'
}

/**
 * 卡片 `data-status`：只映射 CSS 已有分支，未知状态交给默认样式。
 * @param status - 加载状态。
 * @returns `connected` / `error` / `disabled` / `blocked` / `unknown`。
 */
export function pluginCardStatus(status: PluginStatus | undefined): string {
  if (status === 'loaded') return 'connected'
  if (status === 'failed') return 'error'
  if (status === 'disabled') return 'disabled'
  if (status === 'blocked') return 'blocked'
  return 'unknown'
}

/**
 * 左侧状态点：只有加载成功和失败有颜色，禁用/阻塞不用失败色。
 * @param status - 加载状态。
 * @returns `connected` / `error` / `connecting` / `idle`。
 */
export function pluginDotStatus(status: PluginStatus | undefined): string {
  if (status === 'loaded') return 'connected'
  if (status === 'failed') return 'error'
  if (status === 'blocked') return 'connecting'
  return 'idle'
}

/**
 * 依赖声明的展示文本；没有清单的 legacy 插件与“包声明了空依赖”要区分开。
 * @param row - 插件行。
 * @returns 文本。
 */
export function dependencyText(row: PluginViewRow): string {
  if (row.kind === 'legacy') return '旧裸文件没有依赖声明'
  const entries = Object.entries(row.dependencies ?? {})
  if (entries.length === 0) return '无依赖'
  return entries.map(([name, range]) => `${name}@${range}`).join('、')
}

/** 权限声明的展示内容；UI 用它决定是列声明还是写明后端未提供。 */
export type PermissionView =
  | { readonly kind: 'declared'; readonly tools: readonly string[]; readonly services: readonly string[] }
  | { readonly kind: 'legacy' }
  | { readonly kind: 'missing' }

/**
 * 归一化权限声明：只把后端真的报了的 `permissions.tools`/`services` 当声明。
 * @param row - 插件行。
 * @returns 声明视图。
 */
export function permissionView(row: PluginViewRow): PermissionView {
  if (row.permissions !== undefined) {
    return { kind: 'declared', tools: row.permissions.tools, services: row.permissions.services ?? [] }
  }
  if (row.kind === 'legacy') return { kind: 'legacy' }
  return { kind: 'missing' }
}

/**
 * 是否允许删除：只有带清单的包目录能由 `/api/plugins/remove` 删除，legacy 文件不行。
 * @param row - 插件行。
 * @returns 可删除时为 true。
 */
export function canRemovePlugin(row: PluginViewRow): boolean {
  return row.kind === 'package'
}
