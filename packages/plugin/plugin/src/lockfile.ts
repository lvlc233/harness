/**
 * 插件平台在两个 home 级文件上的存储格式：
 *
 * - `<home>/plugins/plugins.lock.json`：已安装工件的锁文件，按 name 记录
 *   version / contentHash / entry / dependencies；键排序、JSON 固定缩进，同一组
 *   工件在任何 home 里都得到同一份字节。
 * - `<home>/plugins.json`：disabled 列表（沿用宿主已有文件），跨进程读-改-写。
 *
 * 锁文件是平台自己写的当前格式，只有 `schemaVersion: 1`；格式不对直接报错，
 * 不猜、不迁移。
 *
 * @module @new-harness/plugin/lockfile
 */

import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@new-harness/atomic-write'

/** 锁文件格式版本。 */
export const PLUGIN_LOCK_SCHEMA_VERSION = 1

/** 锁文件里记录的一个已安装工件。 */
export interface LockedPlugin {
  /** 安装时的版本。 */
  readonly version: string
  /** 安装时的内容哈希。 */
  readonly contentHash: string
  /** 安装时的入口相对路径。 */
  readonly entry: string
  /** 安装时的依赖声明。 */
  readonly dependencies: Readonly<Record<string, string>>
  /** registry 安装时使用的 npm spec；本地目录安装省略。 */
  readonly spec?: string
  /** registry 安装时 npm 报告的 SRI（`sha512-...`）；拿不到时省略。 */
  readonly integrity?: string
}

/** `<home>/plugins/plugins.lock.json` 的内容。 */
export interface PluginLockFile {
  /** 格式版本，当前恒为 1。 */
  readonly schemaVersion: typeof PLUGIN_LOCK_SCHEMA_VERSION
  /** name → 已安装工件。 */
  readonly plugins: Readonly<Record<string, LockedPlugin>>
}

/** 插件平台用到的 home 路径集合。 */
export interface PluginPaths {
  /** live 插件目录。 */
  readonly pluginsDir: string
  /** 锁文件。 */
  readonly lockFile: string
  /** 安装事务日志；只在一笔事务进行中存在。 */
  readonly journalFile: string
  /** 安装暂存区；live 目录可见之前工件只出现在这里。 */
  readonly stagingDir: string
  /** 升级/卸载时旧工件的暂存区。 */
  readonly trashDir: string
  /** disabled 列表文件。 */
  readonly disabledFile: string
}

/** 内容哈希的格式。 */
const CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/

/**
 * 计算插件平台在某个 home 下的路径。
 * @param home - harness home。
 * @returns 路径集合。
 */
export function pluginPaths(home: string): PluginPaths {
  const pluginsDir = join(home, 'plugins')
  return {
    pluginsDir,
    lockFile: join(pluginsDir, 'plugins.lock.json'),
    journalFile: join(pluginsDir, '.install-journal.json'),
    stagingDir: join(pluginsDir, '.staging'),
    trashDir: join(pluginsDir, '.trash'),
    disabledFile: join(home, 'plugins.json'),
  }
}

/**
 * 判定一个值是否为普通对象。
 * @param value - 待判定值。
 * @returns 是非数组对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 校验并构造一个锁条目的冻结副本。
 * @param name - 插件名。
 * @param raw - 原始 JSON 值。
 * @returns 校验后的条目。
 */
function readLockedPlugin(name: string, raw: unknown): LockedPlugin {
  if (!isRecord(raw)) throw new Error(`plugins.lock.json: plugin "${name}" must be an object`)
  const known = new Set(['version', 'contentHash', 'entry', 'dependencies', 'spec', 'integrity'])
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) throw new Error(`plugins.lock.json: plugin "${name}" has unknown field "${key}"`)
  }
  const { version, contentHash, entry, dependencies, spec, integrity } = raw
  if (typeof version !== 'string' || version.trim() === '') {
    throw new Error(`plugins.lock.json: plugin "${name}" has an invalid version`)
  }
  if (typeof contentHash !== 'string' || !CONTENT_HASH_PATTERN.test(contentHash)) {
    throw new Error(`plugins.lock.json: plugin "${name}" has an invalid contentHash`)
  }
  if (typeof entry !== 'string' || entry.trim() === '') {
    throw new Error(`plugins.lock.json: plugin "${name}" has an invalid entry`)
  }
  if (spec !== undefined && (typeof spec !== 'string' || spec.trim() === '')) {
    throw new Error(`plugins.lock.json: plugin "${name}" has an invalid spec`)
  }
  if (integrity !== undefined && (typeof integrity !== 'string' || integrity.trim() === '')) {
    throw new Error(`plugins.lock.json: plugin "${name}" has an invalid integrity`)
  }
  const declaredDependencies: Record<string, string> = {}
  if (!isRecord(dependencies)) {
    throw new Error(`plugins.lock.json: plugin "${name}" dependencies must be an object`)
  }
  for (const [dependency, range] of Object.entries(dependencies)) {
    if (typeof range !== 'string' || range.trim() === '') {
      throw new Error(`plugins.lock.json: plugin "${name}" dependency "${dependency}" has an invalid range`)
    }
    declaredDependencies[dependency] = range
  }
  return Object.freeze({
    version,
    contentHash,
    entry,
    dependencies: Object.freeze(declaredDependencies),
    ...(spec === undefined ? {} : { spec }),
    ...(integrity === undefined ? {} : { integrity }),
  })
}

/**
 * 读锁文件；文件不存在时返回空锁。
 *
 * 文件存在但格式不对时直接报错——锁文件是平台自己的当前格式，不做猜测恢复。
 * @param home - harness home。
 * @returns 校验后的锁文件。
 */
export async function readPluginLockFile(home: string): Promise<PluginLockFile> {
  const { lockFile } = pluginPaths(home)
  let text: string
  try {
    text = await readFile(lockFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return Object.freeze({ schemaVersion: PLUGIN_LOCK_SCHEMA_VERSION, plugins: Object.freeze({}) })
    }
    throw error
  }
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`plugins.lock.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(raw)) throw new Error('plugins.lock.json must contain a JSON object')
  const known = new Set(['schemaVersion', 'plugins'])
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) throw new Error(`plugins.lock.json: unknown field "${key}"`)
  }
  if (raw.schemaVersion !== PLUGIN_LOCK_SCHEMA_VERSION) {
    throw new Error(`plugins.lock.json: unsupported schemaVersion ${JSON.stringify(raw.schemaVersion)}; expected ${PLUGIN_LOCK_SCHEMA_VERSION}`)
  }
  if (!isRecord(raw.plugins)) throw new Error('plugins.lock.json: "plugins" must be an object')
  const plugins: Record<string, LockedPlugin> = {}
  for (const [name, value] of Object.entries(raw.plugins)) {
    plugins[name] = readLockedPlugin(name, value)
  }
  return Object.freeze({ schemaVersion: PLUGIN_LOCK_SCHEMA_VERSION, plugins: Object.freeze(plugins) })
}

/**
 * 把锁文件序列化成固定字节：插件名、依赖名都排序，JSON 两空格缩进加换行。
 * @param lock - 锁文件内容。
 * @returns 序列化文本。
 */
export function serializePluginLockFile(lock: PluginLockFile): string {
  const names = Object.keys(lock.plugins).sort()
  const plugins: Record<string, LockedPlugin> = {}
  for (const name of names) {
    const entry = lock.plugins[name]!
    const dependencies: Record<string, string> = {}
    for (const dependency of Object.keys(entry.dependencies).sort()) {
      dependencies[dependency] = entry.dependencies[dependency]!
    }
    plugins[name] = {
      version: entry.version,
      contentHash: entry.contentHash,
      entry: entry.entry,
      dependencies,
      ...(entry.spec === undefined ? {} : { spec: entry.spec }),
      ...(entry.integrity === undefined ? {} : { integrity: entry.integrity }),
    }
  }
  return `${JSON.stringify({ schemaVersion: PLUGIN_LOCK_SCHEMA_VERSION, plugins }, null, 2)}\n`
}

/**
 * 原子写锁文件；调用方必须已经持有 home 级事务锁。
 * @param home - harness home。
 * @param lock - 锁文件内容。
 */
export async function writePluginLockFile(home: string, lock: PluginLockFile): Promise<void> {
  const { lockFile, pluginsDir } = pluginPaths(home)
  await mkdir(pluginsDir, { recursive: true })
  await writeFileAtomic(lockFile, serializePluginLockFile(lock), { permissions: 0o644 })
}

/**
 * 读 disabled 列表；文件不存在时为空列表。
 * @param home - harness home。
 * @returns 排序后的插件名列表。
 */
export async function readDisabledList(home: string): Promise<string[]> {
  const { disabledFile } = pluginPaths(home)
  let text: string
  try {
    text = await readFile(disabledFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`plugins.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(parsed)) throw new Error('plugins.json must contain a JSON object')
  const disabled = parsed.disabled
  if (!Array.isArray(disabled) || disabled.some((name) => typeof name !== 'string')) {
    throw new Error('plugins.json: "disabled" must be an array of plugin names')
  }
  return [...disabled as string[]].sort()
}

/**
 * 原子写 disabled 列表；会与其它进程的读-改-写互斥。
 * @param home - harness home。
 * @param disabled - 新的禁用列表。
 */
export async function writeDisabledList(home: string, disabled: readonly string[]): Promise<void> {
  const { disabledFile } = pluginPaths(home)
  await mkdir(home, { recursive: true })
  await withFileLock(disabledFile, { waitMs: 10_000 }, async () => {
    await writeFileAtomic(disabledFile, `${JSON.stringify({ disabled: [...new Set(disabled)].sort() })}\n`, { permissions: 0o644 })
  })
}

/**
 * 在跨进程锁内读-改-写 disabled 列表。
 * @param home - harness home。
 * @param mutate - 修改集合的回调。
 * @returns 写入后的排序列表。
 */
export async function mutateDisabledList(home: string, mutate: (disabled: Set<string>) => void): Promise<string[]> {
  const { disabledFile } = pluginPaths(home)
  await mkdir(home, { recursive: true })
  return await withFileLock(disabledFile, { waitMs: 10_000 }, async () => {
    const current = await readDisabledList(home)
    const set = new Set(current)
    mutate(set)
    const next = [...set].sort()
    await writeFileAtomic(disabledFile, `${JSON.stringify({ disabled: next })}\n`, { permissions: 0o644 })
    return next
  })
}
