/**
 * 本地插件包管理：`<home>/plugins/<name>/plugin.json` 声明依赖与工具权限，
 * 按依赖拓扑加载；生命周期由 `PluginHost` 负责（load/reload/disable/enable/
 * install/remove）。
 *
 * 插件是任意代码；每个插件在独立作用域 fiber 上执行，`ctx.on`/`ctx.effect`/
 * `ctx.provide` 这些注册在禁用或重载时会随 fiber 级联撤回。清单只是安装与
 * 依赖契约，不是安全沙箱。
 *
 * @module @new-harness/plugin
 */

import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Service } from 'cordis'
import type { Context, Fiber } from 'cordis'
import type { ToolDefinition } from '@new-harness/tools'
import type { Agent } from '@new-harness/agent'
import { computeContentHash, readArtifact } from './artifact.ts'
import { readPackageManifest, satisfiesRange } from './manifest.ts'
import { planPluginConfig, readPluginConfig } from './configuration.ts'
import type { PluginConfigSnapshot, PluginConfigPlan, PluginConfigValues } from './configuration.ts'
import type { PluginManifest, PluginPermissions } from './manifest.ts'
import { mutateDisabledList, readDisabledList, readPluginLockFile } from './lockfile.ts'
import type { LockedPlugin } from './lockfile.ts'
import { extractPluginTarball, fetchRegistryTarball, parseRegistrySpec } from './registry.ts'
import type { RegistryFetchOptions } from './registry.ts'
import {
  executeInstall,
  executeRemove,
  planInstall as planInstallTransaction,
  recoverPluginTransactions,
} from './transaction.ts'
import type { InstallOptions, InstallPlan, RecoveryOutcome } from './transaction.ts'

export * from './manifest.ts'
export * from './configuration.ts'
export * from './artifact.ts'
export * from './lockfile.ts'
export * from './transaction.ts'
export * from './registry.ts'
export * from './record-views.ts'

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
  /** Validated immutable values from this plugin’s declared schema; empty if not declared. */
  readonly config: PluginConfigValues
  /**
   * 在指定 agent 的域里声明一个工具。
   * @param agent - 目标 agent；工具落在它的域层，随 agent 域解析。
   * @param definition - 工具声明。
   * @returns 移除该工具声明的 disposer。
   */
  declareTool(agent: Agent, definition: ToolDefinition): () => void
}

/** 插件清理函数。 */
export type PluginDisposer = () => void | Promise<void>
/** 插件 apply 签名：可返回清理函数；返回 void 时只能依赖 context 释放。 */
export type PluginApply = (ctx: Context, api: PluginApi) => void | Promise<void> | PluginDisposer

/** 插件状态；`blocked` 表示依赖不满足而没有尝试执行。 */
export type PluginStatus = 'loaded' | 'failed' | 'disabled' | 'blocked'

/** 插件工件的管理来源：经事务安装并记入锁文件，或直接放在 live 目录的 dev 副本。 */
export type PluginSource = 'installed' | 'dev'

/** 一个插件的加载结果。 */
export interface PluginInfo {
  /** 插件名。 */
  readonly name: string
  /** 入口绝对路径。 */
  readonly path: string
  /** 清单声明的版本。 */
  readonly version?: string
  /** 当前状态。 */
  readonly status?: PluginStatus
  /** 加载、依赖、权限或完整性失败时的错误信息。 */
  readonly error?: string
  /** 清单描述。 */
  readonly description?: string
  /** 依赖声明（name → 范围）。 */
  readonly dependencies?: Readonly<Record<string, string>>
  /**
   * 清单 `permissions` 的声明。
   *
   * 只用于展示声明与加载期“声明 vs 实际注册”的比对，不是安全边界。
   */
  readonly permissions?: PluginPermissions
  /** 已安装工件的内锁文件内容哈希；dev 副本省略。 */
  readonly contentHash?: string
  /** registry 安装时锁文件记录的 npm spec；本地目录安装与 dev 副本省略。 */
  readonly spec?: string
  /** `installed` 表示经安装事务进锁文件，`dev` 表示手工放置的目录。 */
  readonly source?: PluginSource
}

/** `installFromRegistry()` 的选项。 */
export interface RegistryInstallOptions extends RegistryFetchOptions {
  /** 覆盖已安装版本；缺省 true，registry 安装按 npm 解析出的版本更新。 */
  readonly replace?: boolean
}

/** 一次 registry 安装的结果。 */
export interface RegistryInstallResult {
  /** 顶层插件的加载状态。 */
  readonly plugin: PluginInfo
  /** 本次实际安装/升级的插件，依赖在前、顶层在后；已满足或同工件 noop 不列入。 */
  readonly installed: readonly PluginInfo[]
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
 * @param permissions - 清单权限声明。
 * @returns 作用域 fiber、插件用的 ctx、已注册工具与关闭函数。
 */
async function createPluginScope(
  ctx: Context,
  name: string,
  permissions: PluginPermissions,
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
  const declaredTools = new Set(permissions.tools)
  const declaredServices = new Set(permissions.services)
  let closed = false
  const assertOpen = (): void => {
    if (closed) throw new Error(`plugin "${name}" scope is closed; registration is no longer allowed`)
  }
  const assertToolDeclared = (tool: string): void => {
    if (declaredTools.has(tool)) return
    // 注册点就失败；错误文本同时带上“声明了但还没注册”的工具，方便一次看清
    // 声明与实现的全部偏差。抛错前已注册的声明内工具由 catch 统一撤回。
    const missing = [...declaredTools].filter((name) => name !== tool && !registeredTools.has(name)).sort()
    const parts: string[] = []
    if (missing.length > 0) parts.push(`declared but not registered: ${missing.join(', ')}`)
    parts.push(`registered but not declared: ${tool}`)
    throw new Error(`plugin "${name}" tool permissions mismatch (${parts.join('; ')})`)
  }
  const assertServiceDeclared = (service: string): void => {
    if (!declaredServices.has(service)) {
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
      const normalized: Record<string, string> = Array.isArray(mixins)
        ? Object.fromEntries(mixins.map((service) => [service, service]))
        : { ...mixins }
      for (const service of Object.values(normalized)) assertServiceDeclared(service)
      scope.mixin(source as object, normalized)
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

/**
 * 执行一个包入口模块。
 * @param ctx - 宿主 context。
 * @param options - harness home。
 * @param name - 插件名。
 * @param path - 入口绝对路径。
 * @param manifest - 包清单。
 * @returns 加载结果与作用域登记。
 */
async function applyEntry(
  ctx: Context,
  options: { home: string },
  name: string,
  path: string,
  manifest: PluginManifest,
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
    const configuration = manifest.configSchema === undefined ? undefined : await readPluginConfig(options.home, name, manifest.configSchema)
    if (configuration?.error !== undefined) throw new Error(configuration.error)
    const module = await import(pathToFileURL(path).href + `?v=${Date.now()}`) as {
      apply?: unknown
      default?: unknown
    }
    const apply = typeof module.apply === 'function'
      ? module.apply
      : typeof module.default === 'function' ? module.default : undefined
    if (apply === undefined) throw new Error('plugin does not export apply()')
    // 每个插件一个作用域 fiber：插件的 ctx.on/ctx.effect/ctx.provide 都挂在它下面，
    // 禁用或重载销毁 fiber 时一起撤回。插件自己 spawn 的进程撤销不了。
    const scope = await createPluginScope(ctx, name, manifest.permissions)
    fiber = scope.fiber
    close = scope.close
    const pluginCtx = scope.ctx
    // 直接 ctx.tools.declare 与 api.declareTool 都经过被拦截的 tools：工具
    // disposer 记在同一个数组里，禁用/重载/权限失败时都能撤回。
    cleanups = scope.toolRemovers
    const api: PluginApi = {
      home: options.home,
      config: configuration?.values ?? Object.freeze({}),
      // 层是 agent 域，撤销仍由插件作用域决定：禁用/重载插件时声明随 cleanups 移除。
      declareTool: (agent, definition) => pluginCtx.tools.declare(definition, { scope: agent.scope }),
    }
    const result = await (apply as PluginApply)(pluginCtx, api)
    assertToolPermissions(name, manifest, scope.registeredTools)
    assertServicePermissions(name, manifest, scope.fiber)
    const info: PluginInfo = {
      name,
      path,
      version: manifest.version,
      description: manifest.description,
      dependencies: manifest.dependencies,
      permissions: manifest.permissions,
      status: 'loaded',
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
        version: manifest.version,
        description: manifest.description,
        dependencies: manifest.dependencies,
        permissions: manifest.permissions,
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
 * 巡检插件作用域 fiber 自己注册的服务，未声明的服务让加载失败。
 *
 * 直接调用 `ctx.provide()` 的路径已经在注册点拦住；这里在 apply 返回时再核对
 * 一遍，兜住绕过包装（例如 `ctx.mixin` 间接声明属性）的服务。`ctx.use()` 加载
 * 的子组件是独立组件，它注册的服务归它自己的声明约束。
 * @param name - 插件名。
 * @param manifest - 清单。
 * @param fiber - 插件的作用域 fiber。
 */
function assertServicePermissions(name: string, manifest: PluginManifest, fiber: Fiber): void {
  const declared = new Set(manifest.permissions.services)
  const extra = [...fiber.provisions]
    .map((impl) => impl.name)
    .filter((service) => !declared.has(service))
    .sort()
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
    const packageEntries = discovered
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
        ...(record === undefined
          ? { source: 'dev' as PluginSource }
          : {
            contentHash: record.contentHash,
            source: 'installed' as PluginSource,
            ...(record.spec === undefined ? {} : { spec: record.spec }),
          }),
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
        info: {
          ...applied.info,
          source: info.source,
          ...(info.contentHash === undefined ? {} : { contentHash: info.contentHash }),
          ...(info.spec === undefined ? {} : { spec: info.spec }),
        },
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
          status: 'failed',
          error: entry.error ?? errors.get(entry.name) ?? 'invalid manifest',
          ...(record === undefined
            ? { source: 'dev' as PluginSource }
            : {
              version: record.version,
              contentHash: record.contentHash,
              dependencies: record.dependencies,
              source: 'installed' as PluginSource,
              ...(record.spec === undefined ? {} : { spec: record.spec }),
            }),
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
          status: 'failed',
          error: `plugin "${name}" is recorded in plugins.lock.json but missing from "${this.pluginsDir}"`,
          version: record.version,
          dependencies: record.dependencies,
          contentHash: record.contentHash,
          source: 'installed',
        },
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
   * Read only this known plugin's validated public settings. No declaration means no settings.
   * @param name - Installed or discovered plugin name.
   * @returns Snapshot, or undefined for a plugin which has no configuration schema.
   */
  async configuration(name: string): Promise<PluginConfigSnapshot | undefined> {
    if (!this.loaded.has(name)) throw new Error(`plugin "${name}" is not known`)
    const schema = this.manifests.get(name)?.configSchema
    return schema === undefined ? undefined : await readPluginConfig(this.home, name, schema)
  }

  /**
   * Create a validated configuration plan; the host owns serialization/apply/rollback.
   * @param name - Installed or discovered plugin name.
   * @param body - Optimistic revision and patch or explicit reset.
   * @returns Validated persistence plan.
   */
  async planConfiguration(name: string, body: Readonly<Record<string, unknown>>): Promise<PluginConfigPlan> {
    if (!this.loaded.has(name)) throw new Error(`plugin "${name}" is not known`)
    const schema = this.manifests.get(name)?.configSchema
    if (schema === undefined) throw new Error(`plugin "${name}" has no declared configuration`)
    return await planPluginConfig(this.home, name, schema, body)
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
    // 先关闭注册面：卸载期间或之后迟到的异步注册会被拒绝，而不是挂回宿主。
    entry.close?.()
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
    this.disabled = new Set(await mutateDisabledList(this.home, (disabled) => { disabled.add(name) }))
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
    const disabled = new Set(await readDisabledList(this.home))
    const manifest = this.manifests.get(name)
    if (manifest === undefined) {
      throw new Error(`cannot enable plugin "${name}": its manifest is not available`)
    }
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
    const record = this.locked.get(name)
    if (record !== undefined) await this.verifyInstalled(name, record)
    this.disabled = new Set(await mutateDisabledList(this.home, (set) => { set.delete(name) }))
    const applied = await applyEntry(this.ctx, { home: this.home }, name, entry.info.path, manifest)
    const info: PluginInfo = {
      ...applied.info,
      source: record === undefined ? 'dev' : 'installed',
      ...(record === undefined ? {} : { contentHash: record.contentHash }),
    }
    this.loaded.set(name, {
      info,
      ...(applied.dispose === undefined ? {} : { dispose: applied.dispose }),
      cleanups: applied.cleanups,
      ...(applied.fiber === undefined ? {} : { fiber: applied.fiber }),
      ...(applied.close === undefined ? {} : { close: applied.close }),
    })
    return info
  }

  /**
   * 计算一次安装计划，不修改 home；Web/CLI 可以先用它展示动作与工件身份。
   * @param sourceDir - 含 `plugin.json` 的源目录。
   * @param options - `replace` 允许覆盖已安装版本。
   * @returns 安装计划。
   */
  async planInstall(sourceDir: string, options: InstallOptions = {}): Promise<InstallPlan> {
    return await planInstallTransaction(this.home, sourceDir, options)
  }

  /**
   * 从一个本地目录安装插件工件到 `<home>/plugins/<name>`。
   *
   * 源目录先进暂存区校验，再原子换进 live；已有版本默认拒绝，`replace` 时走
   * 升级/降级/替换。安装后按依赖顺序重建。
   * @param sourceDir - 含 `plugin.json` 的源目录。
   * @param options - `replace` 允许覆盖已安装版本。
   * @returns 安装后的插件状态。
   */
  async install(sourceDir: string, options: InstallOptions = {}): Promise<PluginInfo> {
    const plan = await planInstallTransaction(this.home, sourceDir, options)
    const name = plan.artifact.name
    if (plan.action === 'noop') {
      await executeInstall(this.home, plan)
      const existing = this.loaded.get(name)
      if (existing !== undefined) return existing.info
      const infos = await this.load()
      return infoOf(infos, name)
    }
    // 先卸载旧实例，避免替换 live 目录时被已加载模块占用（尤其 Windows）。
    if (plan.hadLive) await this.unload(name)
    try {
      await executeInstall(this.home, plan)
    } catch (error) {
      // 事务已回滚到安装前状态；重建内存表，让旧实例继续按旧工件运行。
      await this.load()
      throw error
    }
    return infoOf(await this.load(), name)
  }

  /**
   * 升级/降级/同版本替换一个已安装插件；与安装共用同一事务。
   * @param sourceDir - 含 `plugin.json` 的源目录。
   * @returns 安装后的插件状态。
   */
  async upgrade(sourceDir: string): Promise<PluginInfo> {
    return await this.install(sourceDir, { replace: true })
  }

  /**
   * 从 npm registry 安装插件，并递归安装清单里缺失/版本不满足的插件依赖。
   *
   * registry、tag、range、auth 与 proxy 都交给 npm（`npm pack <spec>`）；平台只
   * 解包、校验并复用本地安装事务。同名插件已满足依赖范围时依赖不重装；环会被
   * 检测并报出路径。跨多个工件的安装不是整体原子事务：每个工件各自回滚，已装
   * 好的依赖会保留（与 npm 行为一致）。
   * @param spec - `name`、`name@version`、`name@range` 或 `@scope/name@...`。
   * @param options - registry 地址、超时与是否覆盖已安装版本。
   * @returns 顶层插件状态与本次实际安装的插件列表。
   */
  async installFromRegistry(spec: string, options: RegistryInstallOptions = {}): Promise<RegistryInstallResult> {
    const root = parseRegistrySpec(spec)
    const changed: string[] = []
    await this.installRegistryNode(spec, options, [], changed)
    const infos = await this.load()
    return Object.freeze({
      plugin: infoOf(infos, root.name),
      installed: Object.freeze(changed.map((name) => infoOf(infos, name))),
    })
  }

  /**
   * 递归安装 registry 上的一个插件：先装依赖（缺失或版本不满足），再装自己。
   * @param spec - 当前节点的 registry spec。
   * @param options - 安装选项。
   * @param stack - 当前递归链上的插件名，用于环检测。
   * @param changed - 实际安装/升级的插件名，依赖在前。
   */
  private async installRegistryNode(
    spec: string,
    options: RegistryInstallOptions,
    stack: readonly string[],
    changed: string[],
  ): Promise<void> {
    const requested = parseRegistrySpec(spec)
    if (stack.includes(requested.name)) {
      throw new Error(`plugin dependency cycle: ${[...stack, requested.name].join(' -> ')}`)
    }
    const workDir = await mkdtemp(join(tmpdir(), 'harness-plugin-registry-'))
    try {
      const tarball = await fetchRegistryTarball(spec, workDir, options)
      const sourceDir = await extractPluginTarball(tarball.tarballPath, join(workDir, 'unpacked'))
      const artifact = await readArtifact(sourceDir)
      if (artifact.name !== requested.name) {
        throw new Error(`registry package "${requested.name}" contains plugin "${artifact.name}"`)
      }
      for (const [dependency, range] of Object.entries(artifact.dependencies)) {
        if (dependency === artifact.name) {
          throw new Error(`plugin dependency cycle: ${[...stack, artifact.name, dependency].join(' -> ')}`)
        }
        const installed = await this.liveManifest(dependency)
        if (installed !== undefined && satisfiesRange(installed.version, range)) continue
        if (stack.includes(dependency)) {
          throw new Error(`plugin dependency cycle: ${[...stack, artifact.name, dependency].join(' -> ')}`)
        }
        await this.installRegistryNode(`${dependency}@${range}`, options, [...stack, artifact.name], changed)
      }
      const plan = await planInstallTransaction(this.home, sourceDir, {
        replace: options.replace ?? true,
        upsert: true,
        provenance: {
          spec,
          ...(tarball.integrity === undefined ? {} : { integrity: tarball.integrity }),
        },
      })
      // 同一工件已装好：noop 只复核完整性，不算本次安装。
      if (plan.action === 'noop') return
      if (plan.hadLive) await this.unload(artifact.name)
      await executeInstall(this.home, plan)
      changed.push(artifact.name)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  }

  /**
   * 删除一个已安装的插件包；依赖方在随后重建时会明确失败。
   * @param name - 插件名。
   * @returns 是否删除了包。
   */
  async remove(name: string): Promise<boolean> {
    if (this.loaded.has(name)) await this.unload(name)
    let removed: boolean
    try {
      removed = await executeRemove(this.home, name)
    } catch (error) {
      await this.load()
      throw error
    }
    if (!removed) {
      await this.load()
      return false
    }
    await this.load()
    return true
  }

  /**
   * 收敛未完成的安装/卸载事务；`load()` 会自动调用，也允许宿主显式触发。
   * @returns 每个被收敛的事务。
   */
  async recover(): Promise<readonly RecoveryOutcome[]> {
    return Object.freeze(await recoverPluginTransactions(this.home))
  }

  /** 卸载全部插件。 */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await this.unloadAll()
    this.loaded.clear()
  }

  /**
   * 读一个已安装（或 dev）插件的清单；目录或清单不可用时返回 undefined。
   * @param name - 插件名。
   * @returns 清单或 undefined。
   */
  private async liveManifest(name: string): Promise<PluginManifest | undefined> {
    try {
      return await readPackageManifest(join(this.pluginsDir, name), name)
    } catch {
      return undefined
    }
  }

  /**
   * 复核一个已安装工件与锁文件一致；不一致时拒绝启用/替换。
   * @param name - 插件名。
   * @param record - 锁文件条目。
   */
  private async verifyInstalled(name: string, record: LockedPlugin): Promise<void> {
    const directory = join(this.pluginsDir, name)
    if (!(await pathExists(directory))) {
      throw new Error(`plugin "${name}" is recorded in plugins.lock.json but missing from "${this.pluginsDir}"`)
    }
    const liveHash = await computeContentHash(directory)
    if (liveHash !== record.contentHash) {
      throw new Error(
        `plugin "${name}" content hash mismatch: plugins.lock.json records ${record.contentHash} but live artifact is ${liveHash}`,
      )
    }
  }

  /** 卸载全部运行实例。 */
  private async unloadAll(): Promise<void> {
    for (const name of [...this.loaded.keys()]) await this.unload(name)
    this.loaded.clear()
  }

  /**
   * 发现插件目录中的包；scoped 插件落在 `<plugins>/@scope/name/`。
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
    const readPackage = async (path: string, name: string): Promise<void> => {
      if (!(await pathExists(join(path, 'plugin.json')))) return
      try {
        discovered.push({ name, path, manifest: await readPackageManifest(path, name) })
      } catch (error) {
        discovered.push({ name, path, error: error instanceof Error ? error.message : String(error) })
      }
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory()) continue
      const path = join(this.pluginsDir, entry.name)
      if (entry.name.startsWith('@')) {
        let children
        try {
          children = await readdir(path, { withFileTypes: true })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        for (const child of children.sort((left, right) => left.name.localeCompare(right.name))) {
          if (!child.isDirectory()) continue
          await readPackage(join(path, child.name), `${entry.name}/${child.name}`)
        }
        continue
      }
      await readPackage(path, entry.name)
    }
    return discovered
  }
}

/**
 * 从加载结果里按名字取一行；取不到时明确失败。
 * @param infos - 插件状态列表。
 * @param name - 插件名。
 * @returns 对应的状态。
 */
function infoOf(infos: readonly PluginInfo[], name: string): PluginInfo {
  const info = infos.find((entry) => entry.name === name)
  if (info === undefined) throw new Error(`plugin "${name}" was not discovered after loading`)
  return info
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

export * from './record-actions.ts'
