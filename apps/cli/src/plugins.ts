/**
 * CLI 的插件管理观察面：插件包管理走 `ctx.pluginHost`，这里只定义结构类型与
 * 文本渲染，避免 CLI 直接依赖 plugin 包（增强由 cordis 声明合并提供）。
 *
 * @module @new-harness/cli/plugins
 */

import type { Context } from 'cordis'

/** 插件状态（与 `@new-harness/plugin` 的 PluginInfo 对齐）。 */
export interface PluginInfoLike {
  /** 插件名。 */
  readonly name: string
  /** 入口绝对路径。 */
  readonly path: string
  /** 版本。 */
  readonly version?: string
  /** 状态。 */
  readonly status?: string
  /** 错误。 */
  readonly error?: string
  /** 来源。 */
  readonly kind?: string
  /** 描述。 */
  readonly description?: string
  /** 依赖声明。 */
  readonly dependencies?: Readonly<Record<string, string>>
}

/** CLI 用到的 PluginHost 形状。 */
export interface PluginHostLike {
  /** 列出插件。 */
  list(): readonly PluginInfoLike[]
  /** 安装本地插件包。 */
  install(sourceDir: string): Promise<PluginInfoLike>
  /** 从 npm registry 安装插件 spec。 */
  installFromRegistry(spec: string): Promise<{ readonly plugin: PluginInfoLike }>
  /** 删除插件包。 */
  remove(name: string): Promise<boolean>
  /** 启用插件。 */
  enable(name: string): Promise<PluginInfoLike>
  /** 禁用插件。 */
  disable(name: string): Promise<void>
  /** 重载插件。 */
  reload(name: string): Promise<PluginInfoLike>
}

/**
 * 从 context 取 PluginHost；没有挂载时返回 undefined。
 * @param ctx - harness context。
 * @returns PluginHost 形状或 undefined。
 */
export function pluginHostOf(ctx: Context): PluginHostLike | undefined {
  return ctx.get('pluginHost') as PluginHostLike | undefined
}

/**
 * 把插件列表渲染成一行一条的文本。
 * @param plugins - 插件状态。
 * @returns 文本输出。
 */
export function renderPlugins(plugins: readonly PluginInfoLike[]): string {
  if (plugins.length === 0) return '(no plugins)\n'
  return plugins.map((plugin) => {
    const version = plugin.version === undefined ? '' : `@${plugin.version}`
    const kind = plugin.kind === undefined ? '' : `  ${plugin.kind}`
    const deps = plugin.dependencies === undefined || Object.keys(plugin.dependencies).length === 0
      ? ''
      : `  deps=${Object.entries(plugin.dependencies).map(([name, range]) => `${name}@${range}`).join(',')}`
    const error = plugin.error === undefined ? '' : `  error=${plugin.error}`
    return `${plugin.name}${version}  ${plugin.status ?? 'unknown'}${kind}${deps}${error}\n`
  }).join('')
}
