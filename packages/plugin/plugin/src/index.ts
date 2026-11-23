/**
 * 本地插件：加载 `<home>/plugins/*.mjs`，调用每个模块导出的 `apply(ctx, api)`。
 *
 * 插件是任意代码，拥有完整 ctx；加载失败只记录错误，不让宿主启动失败。
 * 没有清单、版本、沙箱或卸载协议——插件通过 `ctx.effect` 跟随 context 释放。
 *
 * @module @new-harness/plugin
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from 'cordis'

/** 插件拿到的 API。 */
export interface PluginApi {
  /** harness home。 */
  readonly home: string
}

/** 插件模块期望的导出。 */
export type PluginApply = (ctx: Context, api: PluginApi) => void | Promise<void>

/** 一个插件的加载结果。 */
export interface PluginInfo {
  /** 文件名去掉扩展名。 */
  readonly name: string
  /** 绝对路径。 */
  readonly path: string
  /** 插件导出的版本号；没有时为 undefined。 */
  readonly version?: string
  /** 加载或执行失败时的错误信息。 */
  readonly error?: string
}

/** 插件文件扩展名。 */
const EXTENSIONS = ['.mjs', '.js']

/**
 * 加载并执行全部插件。
 * @param ctx - 插件使用的 context。
 * @param options - harness home。
 * @returns 每个插件的加载结果。
 */
export async function loadPlugins(ctx: Context, options: { home: string }): Promise<readonly PluginInfo[]> {
  const dir = join(options.home, 'plugins')
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
  const infos: PluginInfo[] = []
  for (const file of names.sort()) {
    if (!EXTENSIONS.some((extension) => file.endsWith(extension))) continue
    const path = join(dir, file)
    const name = file.slice(0, file.lastIndexOf('.'))
    try {
      const module = await import(pathToFileURL(path).href + `?v=${Date.now()}`) as {
        apply?: unknown
        default?: unknown
        version?: unknown
      }
      const version = typeof module.version === 'string' ? module.version : undefined
      const apply = typeof module.apply === 'function'
        ? module.apply
        : typeof module.default === 'function' ? module.default : undefined
      if (apply === undefined) {
        infos.push({ name, path, error: 'plugin does not export apply()' })
        continue
      }
      await (apply as PluginApply)(ctx, { home: options.home })
      infos.push({ name, path, ...(version === undefined ? {} : { version }) })
    } catch (error) {
      infos.push({ name, path, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return Object.freeze(infos)
}
