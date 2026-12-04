/**
 * 本地插件：加载 `<home>/plugins/*.mjs`，调用每个模块导出的 `apply(ctx, api)`。
 *
 * 插件是任意代码；每个插件在独立作用域 fiber 上执行，`ctx.on`/`ctx.effect`/
 * `ctx.provide` 这些注册在禁用或重载时会随 fiber 级联撤回。没有清单、版本、
 * 沙箱或卸载协议；插件自己起的进程、写下的文件撤销不了。
 *
 * 插件拿到的 ctx 是两层：服务读取委托给宿主 ctx（与没有作用域之前一致），
 * 注册类成员（`on`/`once`/`effect`/`provide`/`accessor`/`mixin`/`use`/`inject`）
 * 绑在作用域 fiber 上。这样插件照旧能访问宿主能力，而 disable 能真的撤回注册。
 *
 * @module @new-harness/plugin
 */

import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Service } from 'cordis'
import type { Context, Fiber } from 'cordis'
import type { ToolDefinition } from '@new-harness/tools'
import type { Agent } from '@new-harness/agent'
import { scopeOf } from '@new-harness/scope'

/**
 * 插件作用域里改由 scope fiber 承载的 ctx 成员。
 *
 * 只搬「注册」类成员：把它们绑到作用域 fiber 上，禁用/重载时随 fiber 撤回。
 * 读取服务（`ctx.tools` 等）仍走宿主 ctx，语义与没有作用域之前一致。
 */
const SCOPED_MEMBERS = [
  'on',
  'once',
  'effect',
  'provide',
  'accessor',
  'mixin',
  'use',
  'plugin',
  'inject',
] as const

/**
 * 建插件作用域：一个子 fiber，加一个「宿主服务面 + 作用域注册面」的 ctx。
 *
 * 不能直接把组件 fiber 的 ctx 交给插件：Cordis 只让组件访问它 `inject` 声明
 * 的服务，而插件想用哪些宿主服务是加载时才知道的。反过来也不能把宿主 ctx
 * 直接给插件：那样 `ctx.on`/`ctx.effect` 会挂在宿主上，disable 撤回不掉。
 * 所以服务读取委托给宿主 ctx，注册类成员绑到 scope fiber。
 * @param ctx - 宿主 context。
 * @param name - 插件名，用作 fiber 标签。
 * @returns 作用域 fiber 与插件用的 ctx。
 */
async function createPluginScope(ctx: Context, name: string): Promise<{ fiber: Fiber; ctx: Context }> {
  const fiber = ctx.use({ name: `plugin:${name}`, apply() {} })
  await fiber
  const scope = fiber.ctx
  const pluginCtx = Object.create(ctx) as Context
  for (const member of SCOPED_MEMBERS) {
    Object.defineProperty(pluginCtx, member, {
      configurable: true,
      get: () => Reflect.get(scope, member, scope),
    })
  }
  return { fiber, ctx: pluginCtx }
}

/** 插件拿到的 API。 */
export interface PluginApi {
  /** harness home。 */
  readonly home: string
  /**
   * 给指定 agent 注册一个 scoped 工具。
   * @param agent - agent 或它的 id。
   * @param definition - 工具声明。
   * @returns 移除该工具声明的 disposer。
   */
  declareTool(agent: Agent | string, definition: ToolDefinition): () => void
}

/** 插件清理函数。 */
export type PluginDisposer = () => void | Promise<void>
/** 插件 apply 签名：可返回清理函数；返回 void 时只能依赖 context 释放。 */
export type PluginApply = (ctx: Context, api: PluginApi) => void | Promise<void> | PluginDisposer

/** 插件状态。 */
export type PluginStatus = 'loaded' | 'failed' | 'disabled'

/** 一个插件的加载结果。 */
export interface PluginInfo {
  /** 文件名去掉扩展名。 */
  readonly name: string
  /** 绝对路径。 */
  readonly path: string
  /** 插件导出的版本号；没有时为 undefined。 */
  readonly version?: string
  /** 当前状态；旧的 loadPlugins 不填时视为 loaded/failed。 */
  readonly status?: PluginStatus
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
    let fiber: Fiber | undefined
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
      // 每个插件一个子作用域：它注册的监听/effect 跟着 scope fiber 走。
      const scope = await createPluginScope(ctx, name)
      fiber = scope.fiber
      const pluginCtx = scope.ctx
      await (apply as PluginApply)(pluginCtx, {
        home: options.home,
        declareTool: (agent, definition) => pluginCtx.tools.declare(definition, {
          scope: typeof agent === 'string' ? agent : (scopeOf(agent.ctx)?.key ?? String(agent.id)),
        }),
      })
      infos.push({ name, path, status: 'loaded', ...(version === undefined ? {} : { version }) })
    } catch (error) {
      await fiber?.dispose().catch(() => {})
      infos.push({ name, path, status: 'failed', error: error instanceof Error ? error.message : String(error) })
    }
  }
  return Object.freeze(infos)
}

/** 一个已加载插件的内部记录。 */
interface LoadedPlugin {
  info: PluginInfo
  dispose?: PluginDisposer
  cleanups?: Array<() => void>
  /** 插件自己的作用域 fiber；禁用/重载时随它撤回监听与 effect。 */
  fiber?: Fiber
}

/** `PluginHost` 的选项。 */
export interface PluginHostOptions {
  /** harness home。 */
  readonly home: string
}

/**
 * 插件生命周期服务：加载、重载、禁用、启用与卸载。
 *
 * 每个插件在独立 scope 上执行；apply 返回的函数会在重载/卸载时调用。返回
 * void 的插件只能依靠 scope 清理监听/effect，工具声明需要自己返回 disposer。
 */
export class PluginHost extends Service {
  private readonly home: string
  private readonly loaded = new Map<string, LoadedPlugin>()
  private disposed = false

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - harness home。
   */
  constructor(ctx: Context, options: PluginHostOptions) {
    super(ctx, 'pluginHost')
    this.home = options.home
    ctx.effect(() => async () => this.dispose(), 'pluginHost.dispose()')
  }

  /**
   * 扫描并加载全部启用插件。
   * @returns 每个插件的状态。
   */
  async load(): Promise<readonly PluginInfo[]> {
    const disabled = await this.readDisabled()
    const dir = join(this.home, 'plugins')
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
      const name = file.slice(0, file.lastIndexOf('.'))
      const path = join(dir, file)
      if (disabled.has(name)) {
        const info: PluginInfo = { name, path, status: 'disabled' }
        this.loaded.set(name, { info })
        infos.push(info)
        continue
      }
      infos.push(await this.loadOne(name, path))
    }
    return Object.freeze(infos)
  }

  /**
   * 当前插件状态。
   * @returns 插件状态列表。
   */
  list(): readonly PluginInfo[] {
    return Object.freeze([...this.loaded.values()].map((entry) => entry.info))
  }

  /**
   * 重新加载一个插件。
   * @param name - 插件名。
   * @returns 新状态。
   */
  async reload(name: string): Promise<PluginInfo> {
    const entry = this.loaded.get(name)
    if (entry === undefined) throw new Error(`plugin "${name}" is not known`)
    await this.unload(name)
    return await this.loadOne(name, entry.info.path)
  }

  /**
   * 卸载一个插件，但保留其状态记录。
   * @param name - 插件名。
   */
  async unload(name: string): Promise<void> {
    const entry = this.loaded.get(name)
    if (entry === undefined) return
    try {
      await entry.dispose?.()
    } finally {
      for (const cleanup of entry.cleanups ?? []) cleanup()
      entry.cleanups = []
      entry.dispose = undefined
      // 作用域 fiber 销毁会撤回插件通过 scope ctx 注册的监听、effect 与服务。
      const fiber = entry.fiber
      entry.fiber = undefined
      await fiber?.dispose()
    }
  }

  /**
   * 禁用一个插件并持久化。
   * @param name - 插件名。
   */
  async disable(name: string): Promise<void> {
    const entry = this.loaded.get(name)
    if (entry === undefined) throw new Error(`plugin "${name}" is not known`)
    await this.unload(name)
    entry.info = { ...entry.info, status: 'disabled', error: undefined } as PluginInfo
    const disabled = await this.readDisabled()
    disabled.add(name)
    await this.writeDisabled(disabled)
  }

  /**
   * 启用一个插件并加载。
   * @param name - 插件名。
   * @returns 新状态。
   */
  async enable(name: string): Promise<PluginInfo> {
    const entry = this.loaded.get(name)
    if (entry === undefined) throw new Error(`plugin "${name}" is not known`)
    const disabled = await this.readDisabled()
    disabled.delete(name)
    await this.writeDisabled(disabled)
    return await this.loadOne(name, entry.info.path)
  }

  /** 卸载全部插件。 */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const name of [...this.loaded.keys()]) await this.unload(name)
    this.loaded.clear()
  }

  /**
   * 加载一个插件文件。
   * @param name - 插件名。
   * @param path - 绝对路径。
   * @returns 状态。
   */
  private async loadOne(name: string, path: string): Promise<PluginInfo> {
    const cleanups: Array<() => void> = []
    let fiber: Fiber | undefined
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
      if (apply === undefined) throw new Error('plugin does not export apply()')
      // 每个插件一个作用域 fiber：插件的 ctx.on/ctx.effect/ctx.provide 都挂在它下面，
      // 禁用或重载销毁 fiber 时一起撤回。插件自己 spawn 的进程撤销不了。
      const scope = await createPluginScope(this.ctx, name)
      fiber = scope.fiber
      const pluginCtx = scope.ctx
      const api: PluginApi = {
        home: this.home,
        declareTool: (agent, definition) => {
          const agentId = typeof agent === 'string' ? agent : (scopeOf(agent.ctx)?.key ?? String(agent.id))
          const remove = pluginCtx.tools.declare(definition, { scope: agentId })
          cleanups.push(remove)
          return remove
        },
      }
      const result = await (apply as PluginApply)(pluginCtx, api)
      this.loaded.set(name, {
        info: { name, path, status: 'loaded', ...(version === undefined ? {} : { version }) },
        cleanups,
        fiber,
        ...(typeof result === 'function' ? { dispose: result } : {}),
      })
      return this.loaded.get(name)!.info
    } catch (error) {
      for (const cleanup of cleanups) cleanup()
      await fiber?.dispose().catch(() => {})
      const info: PluginInfo = {
        name,
        path,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      }
      this.loaded.set(name, { info })
      return info
    }
  }

  /** 读取禁用列表。 */
  private async readDisabled(): Promise<Set<string>> {
    try {
      const parsed = JSON.parse(await readFile(join(this.home, 'plugins.json'), 'utf8')) as { disabled?: unknown }
      return new Set(Array.isArray(parsed.disabled) ? parsed.disabled.filter((name): name is string => typeof name === 'string') : [])
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set()
      throw error
    }
  }

  /**
   * 写入禁用列表。
   * @param disabled - 禁用插件名。
   */
  private async writeDisabled(disabled: ReadonlySet<string>): Promise<void> {
    await mkdir(this.home, { recursive: true })
    await writeFile(join(this.home, 'plugins.json'), JSON.stringify({ disabled: [...disabled].sort() }) + '\n', 'utf8')
  }
}

declare module 'cordis' {
  interface Context {
    /** 插件生命周期服务。 */
    pluginHost: PluginHost
  }
}
