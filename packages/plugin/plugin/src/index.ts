/**
 * 本地插件包管理：`<home>/plugins/<name>/plugin.json` 声明依赖与工具权限，
 * 按依赖拓扑加载；生命周期由 `PluginHost` 负责（load/reload/disable/enable/
 * install/remove）。
 *
 * 兼容旧的裸 `<home>/plugins/*.mjs`：没有清单、没有依赖与权限校验，仍然可以
 * enable/disable/reload，但不能 install/remove——它们是手动放置的文件。
 *
 * 插件是任意代码；每个插件在独立作用域 fiber 上执行，`ctx.on`/`ctx.effect`/
 * `ctx.provide` 这些注册在禁用或重载时会随 fiber 级联撤回。清单只是安装与
 * 依赖契约，不是安全沙箱。
 *
 * @module @new-harness/plugin
 */

import { cp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { withFileLock, writeFileAtomic } from '@new-harness/atomic-write'
import { Service } from 'cordis'
import type { Context, Fiber } from 'cordis'
import type { ToolDefinition } from '@new-harness/tools'
import type { Agent } from '@new-harness/agent'
import { scopeOf } from '@new-harness/scope'
import { computeContentHash } from './artifact.ts'
import type { PluginArtifact } from './artifact.ts'
import { readPackageManifest, satisfiesRange } from './manifest.ts'
import type { PluginManifest, PluginPermissions } from './manifest.ts'
import { mutateDisabledList, pluginPaths, readDisabledList, readPluginLockFile } from './lockfile.ts'
import type { LockedPlugin, PluginLockFile } from './lockfile.ts'
import {
  executeInstall,
  executeRemove,
  planInstall as planInstallTransaction,
  recoverPluginTransactions,
} from './transaction.ts'
import type { InstallOptions, InstallPlan, RecoveryOutcome } from './transaction.ts'

export * from './manifest.ts'
export * from './artifact.ts'
export * from './lockfile.ts'
export * from './transaction.ts'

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

/** 插件状态；`blocked` 表示依赖不满足而没有尝试执行。 */
export type PluginStatus = 'loaded' | 'failed' | 'disabled' | 'blocked'

/** 插件来源：带清单的包目录，或旧的裸文件。 */
export type PluginKind = 'package' | 'legacy'

/** 插件工件的管理来源：经事务安装并记入锁文件，或直接放在 live 目录的 dev 副本。 */
export type PluginSource = 'installed' | 'dev'

/** 一个插件的加载结果。 */
export interface PluginInfo {
  /** 插件名。 */
  readonly name: string
  /** 入口绝对路径。 */
  readonly path: string
  /** 清单/模块声明的版本。 */
  readonly version?: string
  /** 当前状态。 */
  readonly status?: PluginStatus
  /** 加载、依赖、权限或完整性失败时的错误信息。 */
  readonly error?: string
  /** 来源。 */
  readonly kind?: PluginKind
  /** 清单描述。 */
  readonly description?: string
  /** 依赖声明（name → 范围）；legacy 插件省略。 */
  readonly dependencies?: Readonly<Record<string, string>>
  /**
   * 清单 `permissions` 的声明；legacy 插件省略。
   *
   * 只用于展示声明与加载期“声明 vs 实际注册”的比对，不是安全边界。
   */
  readonly permissions?: PluginPermissions
  /** 已安装工件的内锁文件内容哈希；dev 副本与 legacy 插件省略。 */
  readonly contentHash?: string
  /** `installed` 表示经安装事务进锁文件，`dev` 表示手工放置的目录或 legacy 文件。 */
  readonly source?: PluginSource
}

/**
 * 建插件作用域：一个子 fiber，加一个「宿主服务面 + 作用域注册面」的 ctx。
 *
 * 不能直接把组件 fiber 的 ctx 交给插件：Cordis 只让组件访问它 `inject` 声明
 * 的服务，而插件想用哪些宿主服务是加载时才知道的。反过来也不能把宿主 ctx
 * 直接给插件：那样 `ctx.on`/`ctx.effect` 会挂在宿主上，disable 撤回不掉。
 * 所以服务读取委托给宿主 ctx，注册类成员绑到 scope fiber。
 *
 * 注册面按清单收紧：`ctx.tools.declare()` 与 `ctx.provide()` 在注册点校验
 * `permissions.tools` / `permissions.services`，未声明直接抛错；作用域关闭后
 * 任何迟到（异步）的注册同样被拒绝。工具仍在 apply 返回后与声明精确比对，
 * 服务只约束“不能多注册”。
 * @param ctx - 宿主 context。
 * @param name - 插件名，用作 fiber 标签。
 * @param permissions - 清单权限声明；legacy 传入 undefined 表示不约束。
 * @returns 作用域 fiber、插件用的 ctx、已注册工具与关闭函数。
 */
async function createPluginScope(
  ctx: Context,
  name: string,
  permissions: PluginPermissions | undefined,
): Promise<{
  fiber: Fiber
  ctx: Context
  registeredTools: Set<string>
  toolRemovers: Array<() => void>
  close: () => void
}> {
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
  const declaredTools = permissions === undefined ? undefined : new Set(permissions.tools)
  const declaredServices = permissions === undefined ? undefined : new Set(permissions.services)
  let closed = false
  const assertOpen = (): void => {
    if (closed) throw new Error(`plugin "${name}" scope is closed; registration is no longer allowed`)
  }
  const assertToolDeclared = (tool: string): void => {
    if (declaredTools !== undefined && !declaredTools.has(tool)) {
      throw new Error(`plugin "${name}" tool permissions mismatch (registered but not declared: ${tool})`)
    }
  }
  const assertServiceDeclared = (service: string): void => {
    if (declaredServices !== undefined && !declaredServices.has(service)) {
      throw new Error(`plugin "${name}" service permissions mismatch (provided but not declared: ${service})`)
    }
  }
  const registeredTools = new Set<string>()
  const toolRemovers: Array<() => void> = []
  const tools = ctx.tools
  const trackedTools = new Proxy(tools, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (property === 'declare' && typeof value === 'function') {
        return (definition: ToolDefinition, options?: Parameters<typeof tools.declare>[1]) => {
          assertOpen()
          assertToolDeclared(definition.name)
          const remove = target.declare(definition, options)
          registeredTools.add(definition.name)
          toolRemovers.push(remove)
          return remove
        }
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  Object.defineProperty(pluginCtx, 'tools', { configurable: true, get: () => trackedTools })
  // `provide` / `accessor` / `mixin` 是服务的注册入口，覆盖作用域 getter 以拦住
  // 未声明的服务名；`ctx.use()` 里子组件注册的服务在 apply 返回后统一巡检。
  Object.defineProperty(pluginCtx, 'provide', {
    configurable: true,
    get: () => (service: string, value?: unknown) => {
      assertOpen()
      assertServiceDeclared(service)
      return scope.provide(service, value)
    },
  })
  Object.defineProperty(pluginCtx, 'accessor', {
    configurable: true,
    get: () => (service: string, options: Parameters<Context['accessor']>[1]) => {
      assertOpen()
      assertServiceDeclared(service)
      scope.accessor(service, options)
    },
  })
  Object.defineProperty(pluginCtx, 'mixin', {
    configurable: true,
    get: () => (source: unknown, mixins: readonly string[] | Readonly<Record<string, string>>) => {
      assertOpen()
      const names = Array.isArray(mixins) ? mixins : Object.values(mixins)
      for (const service of names) assertServiceDeclared(service)
      scope.mixin(source as object, mixins as string[] | Record<string, string>)
    },
  })
  return {
    fiber,
    ctx: pluginCtx,
    registeredTools,
    toolRemovers,
    close: () => { closed = true },
  }
}

/** 插件文件扩展名（legacy 裸文件）。 */
const EXTENSIONS = ['.mjs', '.js']

/**
 * 加载并执行全部 legacy 裸文件插件（无清单、无依赖/权限校验）。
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
    const name = file.slice(0, file.lastIndexOf('.'))
    const applied = await applyEntry(ctx, options, name, join(dir, file), undefined)
    infos.push(applied.info)
  }
  return Object.freeze(infos)
}

/**
 * 执行一个入口模块。
 * @param ctx - 宿主 context。
 * @param options - harness home。
 * @param name - 插件名。
 * @param path - 入口绝对路径。
 * @param manifest - 包清单；legacy 时 undefined。
 * @returns 加载结果与作用域登记。
 */
async function applyEntry(
  ctx: Context,
  options: { home: string },
  name: string,
  path: string,
  manifest: PluginManifest | undefined,
): Promise<{
  info: PluginInfo
  fiber?: Fiber
  dispose?: PluginDisposer
  cleanups: Array<() => void>
  close?: () => void
}> {
  let cleanups: Array<() => void> = []
  let fiber: Fiber | undefined
  let close: (() => void) | undefined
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
    const scope = await createPluginScope(ctx, name, manifest?.permissions)
    fiber = scope.fiber
    close = scope.close
    const pluginCtx = scope.ctx
    // 直接 ctx.tools.declare 与 api.declareTool 都经过被拦截的 tools：工具
    // disposer 记在同一个数组里，禁用/重载/权限失败时都能撤回。
    cleanups = scope.toolRemovers
    const api: PluginApi = {
      home: options.home,
      declareTool: (agent, definition) => {
        const agentId = typeof agent === 'string' ? agent : (scopeOf(agent.ctx)?.key ?? String(agent.id))
        return pluginCtx.tools.declare(definition, { scope: agentId })
      },
    }
    const result = await (apply as PluginApply)(pluginCtx, api)
    if (manifest !== undefined) {
      assertToolPermissions(name, manifest, scope.registeredTools)
      assertServicePermissions(name, manifest, scope.fiber)
    }
    const info: PluginInfo = {
      name,
      path,
      ...(manifest === undefined
        ? (version === undefined ? {} : { version })
        : {
          version: manifest.version,
          description: manifest.description,
          dependencies: manifest.dependencies,
          permissions: manifest.permissions,
        }),
      status: 'loaded',
      kind: manifest === undefined ? 'legacy' : 'package',
    }
    return {
      info,
      fiber,
      ...(typeof result === 'function' ? { dispose: result } : {}),
      cleanups,
      ...(close === undefined ? {} : { close }),
    }
  } catch (error) {
    close?.()
    for (const cleanup of cleanups) cleanup()
    await fiber?.dispose().catch(() => {})
    return {
      info: {
        name,
        path,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        kind: manifest === undefined ? 'legacy' : 'package',
        ...(manifest === undefined
          ? {}
          : {
            version: manifest.version,
            description: manifest.description,
            dependencies: manifest.dependencies,
            permissions: manifest.permissions,
          }),
      },
      cleanups: [],
    }
  }
}

/**
 * 比对清单声明的工具与实际注册的工具；多一个或少一个都报错。
 * @param name - 插件名。
 * @param manifest - 清单。
 * @param registered - 实际注册的工具名。
 */
function assertToolPermissions(name: string, manifest: PluginManifest, registered: ReadonlySet<string>): void {
  const declared = new Set(manifest.permissions.tools)
  const missing = [...declared].filter((tool) => !registered.has(tool)).sort()
  const extra = [...registered].filter((tool) => !declared.has(tool)).sort()
  if (missing.length === 0 && extra.length === 0) return
  const parts: string[] = []
  if (missing.length > 0) parts.push(`declared but not registered: ${missing.join(', ')}`)
  if (extra.length > 0) parts.push(`registered but not declared: ${extra.join(', ')}`)
  throw new Error(`plugin "${name}" tool permissions mismatch (${parts.join('; ')})`)
}

/**
 * 巡检作用域 fiber（含 `ctx.use()` 子组件）注册的服务，未声明的服务让加载失败。
 *
 * 直接调用 `ctx.provide()` 的路径已经在注册点拦住；这里兜住通过子组件注册的
 * 服务，保证“未声明服务不能注册”在 apply 返回时成立。
 * @param name - 插件名。
 * @param manifest - 清单。
 * @param fiber - 插件的根作用域 fiber。
 */
function assertServicePermissions(name: string, manifest: PluginManifest, fiber: Fiber): void {
  const declared = new Set(manifest.permissions.services)
  const provided = new Set<string>()
  const visit = (current: Fiber): void => {
    for (const impl of current.provisions) provided.add(impl.name)
    for (const child of current.runtime?.fibers ?? []) visit(child)
  }
  visit(fiber)
  const extra = [...provided].filter((service) => !declared.has(service)).sort()
  if (extra.length > 0) {
    throw new Error(`plugin "${name}" service permissions mismatch (provided but not declared: ${extra.join(', ')})`)
  }
}

/**
 * 判断依赖类错误是否应显示为 `blocked`（而不是配置/执行失败）。
 * @param error - 错误文本。
 * @returns 属于依赖阻塞时为 true。
 */
function isBlockedError(error: string): boolean {
  return error.includes('blocked')
    || /depends on missing plugin/.test(error)
    || /requires ".*", but .* is installed/.test(error)
    || /depends on itself/.test(error)
}

/** 一个已加载插件的内部记录。 */
interface LoadedPlugin {
  info: PluginInfo
  dispose?: PluginDisposer
  cleanups?: Array<() => void>
  /** 插件自己的作用域 fiber；禁用/重载时随它撤回监听与 effect。 */
  fiber?: Fiber
  /** 关闭注册面；关闭后迟到的异步注册会被拒绝。 */
  close?: () => void
}

/** 发现阶段的一个候选。 */
interface DiscoveredPlugin {
  readonly name: string
  readonly path: string
  readonly kind: PluginKind
  readonly manifest?: PluginManifest
  readonly error?: string
}

/** `PluginHost` 的选项。 */
export interface PluginHostOptions {
  /** harness home。 */
  readonly home: string
}

/**
 * 插件生命周期服务：发现、按依赖加载、启用/禁用/重载，以及插件包的安装与删除。
 *
 * 每次 `load()` 都重建整张表：先卸载旧实例，再按依赖拓扑加载。错误不会抛出到
 * 宿主启动（坏插件只记录状态），但依赖/权限/清单错误会带明确文本出现在
 * `list()` 与 harness 的 `plugins` 结果里。
 */
export class PluginHost extends Service {
  private readonly home: string
  private readonly pluginsDir: string
  private readonly loaded = new Map<string, LoadedPlugin>()
  private manifests = new Map<string, PluginManifest>()
  /** 最近一次 load 读到的锁文件条目；安装/启用时用它校验工件身份。 */
  private locked = new Map<string, LockedPlugin>()
  private disabled = new Set<string>()
  private disposed = false

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - harness home。
   */
  constructor(ctx: Context, options: PluginHostOptions) {
    super(ctx, 'pluginHost')
    this.home = options.home
    this.pluginsDir = join(options.home, 'plugins')
    ctx.effect(() => async () => this.dispose(), 'pluginHost.dispose()')
  }

  /**
   * 重新发现并加载全部启用插件；返回按加载顺序的状态。
   * @returns 每个插件的状态。
   */
  async load(): Promise<readonly PluginInfo[]> {
    if (this.disposed) return Object.freeze([])
    await this.unloadAll()
    await this.recover()
    this.disabled = new Set(await readDisabledList(this.home))
    this.locked = new Map(Object.entries((await readPluginLockFile(this.home)).plugins))
    const discovered = await this.discover()
    const packageEntries = discovered.filter((entry) => entry.kind === 'package')
    const legacyEntries = discovered.filter((entry) => entry.kind === 'legacy')
    const byName = new Map<string, DiscoveredPlugin>()
    for (const entry of packageEntries) byName.set(entry.name, entry)
    this.manifests = new Map(
      packageEntries
        .filter((entry): entry is DiscoveredPlugin & { manifest: PluginManifest } => entry.manifest !== undefined)
        .map((entry) => [entry.name, entry.manifest]),
    )
    const errors = new Map<string, string>()
    for (const entry of packageEntries) {
      if (entry.error !== undefined) errors.set(entry.name, entry.error)
    }
    // 已安装工件必须和锁文件对得上：live 内容变了就拒绝执行，不把被改过的代码
    // 当成锁文件里那个版本。
    for (const entry of packageEntries) {
      const record = this.locked.get(entry.name)
      if (record === undefined || entry.manifest === undefined) continue
      try {
        const liveHash = await computeContentHash(entry.path)
        if (liveHash !== record.contentHash) {
          errors.set(
            entry.name,
            `plugin "${entry.name}" content hash mismatch: plugins.lock.json records ${record.contentHash} but live artifact is ${liveHash}`,
          )
        }
      } catch (error) {
        errors.set(entry.name, `plugin "${entry.name}" could not be verified: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // 依赖缺失/不满足/被禁用：先把直接失败记下来，再把错误传给依赖方。
    const dependenciesOf = (name: string): Readonly<Record<string, string>> => this.manifests.get(name)?.dependencies ?? {}
    for (const [name, manifest] of this.manifests) {
      for (const [dependency, range] of Object.entries(manifest.dependencies)) {
        if (dependency === name) {
          errors.set(name, `plugin "${name}" depends on itself`)
          continue
        }
        const target = byName.get(dependency)
        if (target === undefined) {
          errors.set(name, `plugin "${name}" depends on missing plugin "${dependency}"`)
        } else if (target.error !== undefined) {
          errors.set(name, `plugin "${name}" is blocked: dependency "${dependency}" failed to load: ${target.error}`)
        } else if (this.disabled.has(dependency)) {
          errors.set(name, `plugin "${name}" is blocked: dependency "${dependency}" is disabled`)
        } else if (target.manifest !== undefined && !satisfiesRange(target.manifest.version, range)) {
          errors.set(name, `plugin "${name}" requires "${dependency}" ${range}, but ${target.manifest.version} is installed`)
        }
      }
    }
    // 环：在有效清单之间 DFS；环上的节点都记错。
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const stack: string[] = []
    const cycleNodes = new Set<string>()
    const visit = (name: string): void => {
      if (visited.has(name)) return
      if (visiting.has(name)) {
        const start = stack.indexOf(name)
        for (const node of stack.slice(start)) cycleNodes.add(node)
        return
      }
      visiting.add(name)
      stack.push(name)
      for (const dependency of Object.keys(dependenciesOf(name))) {
        if (this.manifests.has(dependency)) visit(dependency)
      }
      stack.pop()
      visiting.delete(name)
      visited.add(name)
    }
    for (const name of this.manifests.keys()) visit(name)
    for (const name of cycleNodes) errors.set(name, `plugin "${name}" is part of a dependency cycle`)
    // 错误向依赖方传播，直到稳定。
    for (let changed = true; changed;) {
      changed = false
      for (const [name, manifest] of this.manifests) {
        if (errors.has(name)) continue
        for (const dependency of Object.keys(manifest.dependencies)) {
          const detail = errors.get(dependency)
          if (detail !== undefined) {
            errors.set(name, `plugin "${name}" is blocked by dependency "${dependency}": ${detail}`)
            changed = true
            break
          }
        }
      }
    }
    // 拓扑序：依赖在前；同层按名字排序。
    const ordered: string[] = []
    const appended = new Set<string>()
    const append = (name: string): void => {
      if (appended.has(name)) return
      appended.add(name)
      const dependencies = Object.keys(dependenciesOf(name)).sort()
      for (const dependency of dependencies) {
        if (this.manifests.has(dependency)) append(dependency)
      }
      if (!ordered.includes(name)) ordered.push(name)
    }
    for (const name of [...this.manifests.keys()].sort()) append(name)
    for (const name of ordered) {
      const entry = byName.get(name)!
      const manifest = this.manifests.get(name)
      const error = errors.get(name)
      const record = this.locked.get(name)
      // 对外暴露入口文件路径；启用时直接 import 它，不再拼目录。
      const entryPath = manifest === undefined ? entry.path : join(entry.path, manifest.entry)
      const info: PluginInfo = {
        name,
        path: entryPath,
        ...(manifest === undefined ? {} : {
          version: manifest.version,
          description: manifest.description,
          dependencies: manifest.dependencies,
          permissions: manifest.permissions,
        }),
        kind: 'package',
        ...(record === undefined
          ? { source: 'dev' as PluginSource }
          : { contentHash: record.contentHash, source: 'installed' as PluginSource }),
        ...(error !== undefined
          ? { status: (isBlockedError(error) ? 'blocked' : 'failed') as PluginStatus, error }
          : this.disabled.has(name)
            ? { status: 'disabled' as PluginStatus }
            : manifest === undefined
              ? { status: 'failed' as PluginStatus, error: entry.error ?? 'invalid manifest' }
              : {}),
      }
      if (info.status !== undefined && info.status !== 'loaded') {
        this.loaded.set(name, { info })
        continue
      }
      if (manifest === undefined) {
        this.loaded.set(name, { info: { ...info, status: 'failed', error: entry.error ?? 'invalid manifest' } })
        continue
      }
      const applied = await applyEntry(this.ctx, { home: this.home }, name, join(entry.path, manifest.entry), manifest)
      this.loaded.set(name, {
        info: { ...applied.info, source: info.source, ...(info.contentHash === undefined ? {} : { contentHash: info.contentHash }) },
        ...(applied.dispose === undefined ? {} : { dispose: applied.dispose }),
        cleanups: applied.cleanups,
        ...(applied.fiber === undefined ? {} : { fiber: applied.fiber }),
        ...(applied.close === undefined ? {} : { close: applied.close }),
      })
    }
    // 清单损坏的包没有进入拓扑（没有 manifest），也要以 failed 状态出现在列表里。
    for (const entry of packageEntries) {
      if (this.loaded.has(entry.name)) continue
      const record = this.locked.get(entry.name)
      this.loaded.set(entry.name, {
        info: {
          name: entry.name,
          path: entry.path,
          kind: 'package',
          status: 'failed',
          error: entry.error ?? errors.get(entry.name) ?? 'invalid manifest',
          ...(record === undefined
            ? { source: 'dev' as PluginSource }
            : { version: record.version, contentHash: record.contentHash, dependencies: record.dependencies, source: 'installed' as PluginSource }),
        },
      })
    }
    // 锁文件里有、live 目录里没有的工件是明确的失败行，不静默丢掉。
    for (const [name, record] of [...this.locked.entries()].sort(([left], [right]) => left.localeCompare(right))) {
      if (byName.has(name)) continue
      this.loaded.set(name, {
        info: {
          name,
          path: join(this.pluginsDir, name),
          kind: 'package',
          status: 'failed',
          error: `plugin "${name}" is recorded in plugins.lock.json but missing from "${this.pluginsDir}"`,
          version: record.version,
          dependencies: record.dependencies,
          contentHash: record.contentHash,
          source: 'installed',
        },
      })
    }
    for (const entry of legacyEntries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (packageEntries.some((candidate) => candidate.name === entry.name)) {
        this.loaded.set(entry.name, {
          info: {
            name: entry.name,
            path: entry.path,
            kind: 'legacy',
            status: 'failed',
            error: `legacy plugin "${entry.name}" collides with a plugin package of the same name; rename or remove one`,
          },
        })
        continue
      }
      if (this.disabled.has(entry.name)) {
        this.loaded.set(entry.name, { info: { name: entry.name, path: entry.path, kind: 'legacy', status: 'disabled' } })
        continue
      }
      const applied = await applyEntry(this.ctx, { home: this.home }, entry.name, entry.path, undefined)
      this.loaded.set(entry.name, {
        info: { ...applied.info, source: 'dev' },
        ...(applied.dispose === undefined ? {} : { dispose: applied.dispose }),
        cleanups: applied.cleanups,
        ...(applied.fiber === undefined ? {} : { fiber: applied.fiber }),
        ...(applied.close === undefined ? {} : { close: applied.close }),
      })
    }
    return this.list()
  }

  /**
   * 当前插件状态，按最近一次加载顺序。
   * @returns 插件状态列表。
   */
  list(): readonly PluginInfo[] {
    return Object.freeze([...this.loaded.values()].map((entry) => entry.info))
  }

  /**
   * 重新加载一个插件（v1 等价于按依赖顺序重建全部插件）。
   * @param name - 插件名。
   * @returns 新状态。
   */
  async reload(name: string): Promise<PluginInfo> {
    if (!this.loaded.has(name)) throw new Error(`plugin "${name}" is not known`)
    const infos = await this.load()
    const info = infos.find((entry) => entry.name === name)
    if (info === undefined) throw new Error(`plugin "${name}" disappeared during reload`)
    return info
  }

  /**
   * 卸载一个插件的运行实例，但保留状态记录。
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
   * 禁用一个插件并持久化；有已加载的插件包依赖它时拒绝。
   * @param name - 插件名。
   */
  async disable(name: string): Promise<void> {
    const entry = this.loaded.get(name)
    if (entry === undefined) throw new Error(`plugin "${name}" is not known`)
    if (entry.info.status === 'disabled') return
    const dependents = [...this.manifests.entries()]
      .filter(([candidate, manifest]) => candidate !== name
        && Object.hasOwn(manifest.dependencies, name)
        && this.loaded.get(candidate)?.info.status === 'loaded')
      .map(([candidate]) => candidate)
      .sort()
    if (dependents.length > 0) {
      throw new Error(`cannot disable plugin "${name}": enabled plugins depend on it: ${dependents.join(', ')}`)
    }
    await this.unload(name)
    this.disabled = await this.mutateDisabled((disabled) => disabled.add(name))
    this.loaded.set(name, {
      info: {
        ...entry.info,
        status: 'disabled',
        error: undefined,
      },
    })
  }

  /**
   * 启用一个插件并加载；依赖缺失、版本不满足或被禁用时明确失败。
   * @param name - 插件名。
   * @returns 新状态。
   */
  async enable(name: string): Promise<PluginInfo> {
    const entry = this.loaded.get(name)
    if (entry === undefined) throw new Error(`plugin "${name}" is not known`)
    // 已经加载：enable 是幂等的，不能重复 apply（否则同一工具会被声明两次）。
    if (entry.info.status === 'loaded') return entry.info
    const disabled = await this.readDisabled()
    const manifest = this.manifests.get(name)
    if (manifest !== undefined) {
      for (const [dependency, range] of Object.entries(manifest.dependencies)) {
        const target = this.manifests.get(dependency)
        if (target === undefined) throw new Error(`cannot enable plugin "${name}": dependency "${dependency}" is not installed`)
        if (disabled.has(dependency)) throw new Error(`cannot enable plugin "${name}": dependency "${dependency}" is disabled`)
        if (!satisfiesRange(target.version, range)) {
          throw new Error(`cannot enable plugin "${name}": requires "${dependency}" ${range}, but ${target.version} is installed`)
        }
        const loaded = this.loaded.get(dependency)
        if (loaded?.info.status !== 'loaded') {
          throw new Error(`cannot enable plugin "${name}": dependency "${dependency}" is not loaded (${loaded?.info.status ?? 'missing'})`)
        }
      }
    }
    this.disabled = await this.mutateDisabled((set) => set.delete(name))
    const applied = await applyEntry(this.ctx, { home: this.home }, name, entry.info.path, manifest)
    this.loaded.set(name, {
      info: applied.info,
      ...(applied.dispose === undefined ? {} : { dispose: applied.dispose }),
      cleanups: applied.cleanups,
      ...(applied.fiber === undefined ? {} : { fiber: applied.fiber }),
    })
    return applied.info
  }

  /**
   * 从一个本地目录安装插件包到 `<home>/plugins/<name>`；安装后按依赖顺序重建。
   * @param sourceDir - 含 plugin.json 的源目录。
   * @returns 安装后的插件状态。
   */
  async install(sourceDir: string): Promise<PluginInfo> {
    const manifest = await this.readSourceManifest(sourceDir)
    const destination = join(this.pluginsDir, manifest.name)
    if (await pathExists(destination)) {
      throw new Error(`plugin "${manifest.name}" is already installed at "${destination}"`)
    }
    await mkdir(this.pluginsDir, { recursive: true })
    await cp(sourceDir, destination, { recursive: true })
    this.disabled = await this.mutateDisabled((disabled) => disabled.delete(manifest.name))
    const infos = await this.load()
    const info = infos.find((entry) => entry.name === manifest.name)
    if (info === undefined) throw new Error(`installed plugin "${manifest.name}" was not discovered`)
    return info
  }

  /**
   * 删除一个已安装的插件包；依赖方在随后重建时会明确失败。
   * @param name - 插件名。
   * @returns 是否删除了包。
   */
  async remove(name: string): Promise<boolean> {
    const manifest = this.manifests.get(name)
    const entry = this.loaded.get(name)
    if (manifest === undefined && entry?.info.kind !== 'package') return false
    await this.unload(name)
    const destination = join(this.pluginsDir, name)
    if (!(await pathExists(destination))) return false
    await rm(destination, { recursive: true, force: true })
    this.disabled = await this.mutateDisabled((disabled) => disabled.delete(name))
    this.manifests.delete(name)
    this.loaded.delete(name)
    await this.load()
    return true
  }

  /** 卸载全部插件。 */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await this.unloadAll()
    this.loaded.clear()
  }

  /**
   * 读源目录清单；目录名与清单 name 可以不同，安装后以清单 name 为准。
   * @param sourceDir - 源目录。
   * @returns 校验后的清单。
   */
  private async readSourceManifest(sourceDir: string): Promise<PluginManifest> {
    let raw: unknown
    try {
      raw = JSON.parse((await readFile(join(sourceDir, 'plugin.json'), 'utf8')).replace(/^\uFEFF/, ''))
    } catch (error) {
      throw new Error(`cannot install plugin from "${sourceDir}": ${error instanceof Error ? error.message : String(error)}`)
    }
    const name = (raw as { name?: unknown } | null)?.name
    if (typeof name !== 'string') throw new Error('plugin.json: "name" must be a non-empty string')
    return await readPackageManifest(sourceDir, name)
  }

  /** 卸载全部运行实例。 */
  private async unloadAll(): Promise<void> {
    for (const name of [...this.loaded.keys()]) await this.unload(name)
    this.loaded.clear()
  }

  /**
   * 发现插件目录中的包与 legacy 文件。
   * @returns 候选列表。
   */
  private async discover(): Promise<DiscoveredPlugin[]> {
    let entries
    try {
      entries = await readdir(this.pluginsDir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const discovered: DiscoveredPlugin[] = []
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const path = join(this.pluginsDir, entry.name)
      if (entry.isDirectory()) {
        if (!(await pathExists(join(path, 'plugin.json')))) continue
        try {
          const manifest = await readPackageManifest(path, entry.name)
          discovered.push({ name: entry.name, path, kind: 'package', manifest })
        } catch (error) {
          discovered.push({
            name: entry.name,
            path,
            kind: 'package',
            error: error instanceof Error ? error.message : String(error),
          })
        }
      } else if (entry.isFile() && EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
        discovered.push({
          name: entry.name.slice(0, entry.name.lastIndexOf('.')),
          path,
          kind: 'legacy',
        })
      }
    }
    return discovered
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
   * 在跨进程锁内读-改-写 `plugins.json` 的禁用列表。
   * @param mutate - 修改集合的回调。
   * @returns 写入后的禁用集合。
   */
  private async mutateDisabled(mutate: (disabled: Set<string>) => void): Promise<Set<string>> {
    await mkdir(this.home, { recursive: true })
    const file = join(this.home, 'plugins.json')
    return await withFileLock(file, { waitMs: 2_000 }, async () => {
      const disabled = await this.readDisabled()
      mutate(disabled)
      await writeFileAtomic(file, JSON.stringify({ disabled: [...disabled].sort() }) + '\n', { permissions: 0o644 })
      return disabled
    })
  }
}

/**
 * 判断路径是否存在。
 * @param path - 绝对路径。
 * @returns 存在时为 true。
 */
async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

declare module 'cordis' {
  interface Context {
    /** 插件生命周期服务。 */
    pluginHost: PluginHost
  }
}
