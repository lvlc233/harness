/**
 * 插件安装事务：plan → stage → verify → activate → commit，失败或中断回滚。
 *
 * 关键不变量是 live `<home>/plugins/<name>` 只会出现完整工件：
 *
 * 1. 源目录先复制到 `<home>/plugins/.staging/<name>-<uuid>`，清单、依赖、版本、
 *    权限与内容哈希都在暂存区校验通过后才进入 live 目录；
 * 2. 激活是对同文件系统目录的 rename：已有版本先移到 `.trash`，暂存区再 rename
 *    到 live，任何时刻 live 要么是旧工件、要么是新工件、要么暂时不存在，不会
 *    出现复制到一半的目录；
 * 3. 锁文件写入是提交点；提交前失败回滚到旧目录与旧锁条目，提交后失败则前滚
 *    清理。事务日志 `.install-journal.json` 让下一次 `recover()` 在进程被杀后
 *    仍能判定提交与否并收敛。
 *
 * 锁文件是唯一的已安装事实；暂存区与回收站不参与发现与锁。
 *
 * @module @new-harness/plugin/transaction
 */

import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rename, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@new-harness/atomic-write'
import { compareSemver, parseSemver, readPackageManifest, satisfiesRange } from './manifest.ts'
import type { PluginManifest } from './manifest.ts'
import { computeContentHash, readArtifact } from './artifact.ts'
import type { PluginArtifact } from './artifact.ts'
import {
  PLUGIN_LOCK_SCHEMA_VERSION,
  mutateDisabledList,
  pluginPaths,
  readDisabledList,
  readPluginLockFile,
  writeDisabledList,
  writePluginLockFile,
} from './lockfile.ts'
import type { LockedPlugin, PluginLockFile } from './lockfile.ts'

/** 事务锁最长等待时间；安装/卸载是文件操作，不该长时间占锁。 */
const LOCK_WAIT_MS = 10_000

/** 事务阶段；日志按顺序推进，用于崩溃后定位到中断点附近的状态。 */
export type TransactionPhase = 'planned' | 'staged' | 'verified' | 'backed-up' | 'activated' | 'committed'

/** 一次安装计划相对当前 home 的动作。 */
export type InstallAction = 'install' | 'upgrade' | 'downgrade' | 'replace' | 'noop'

/** 一次安装计划；`planInstall()` 产出的纯数据，不落盘。 */
export interface InstallPlan {
  /** 相对当前 live 与锁文件的动作。 */
  readonly action: InstallAction
  /** 待安装工件。 */
  readonly artifact: PluginArtifact
  /** 安装源目录绝对路径。 */
  readonly sourceDir: string
  /** live 目标目录。 */
  readonly destination: string
  /** 计划时 live 是否已有包目录。 */
  readonly hadLive: boolean
  /** 计划时锁文件里的旧条目。 */
  readonly previous?: LockedPlugin
  /** registry 安装的来源；本地目录安装省略。 */
  readonly provenance?: InstallProvenance
}

/** registry 安装的来源信息，写进锁文件。 */
export interface InstallProvenance {
  /** npm spec，例如 `alpha@^1.2.0`。 */
  readonly spec: string
  /** npm pack 报告的 SRI（`sha512-...`）；拿不到时省略。 */
  readonly integrity?: string
}

/** `install()` 的选项。 */
export interface InstallOptions {
  /** 覆盖已安装版本（升级/降级/同版本替换走同一个事务）；未安装时 `install()` 语义报错。 */
  readonly replace?: boolean
  /** 允许“已安装就替换、未安装就安装”；registry 安装用。 */
  readonly upsert?: boolean
  /** registry 来源信息；本地目录安装省略。 */
  readonly provenance?: InstallProvenance
}

/** 事务测试注入点。 */
export interface TransactionOptions {
  /** 每个阶段落日志后调用；抛错按普通失败回滚。 */
  readonly onPhase?: (phase: TransactionPhase) => void | Promise<void>
  /** 到达该阶段后抛 `TransactionInterruptedError` 并保留事务日志，模拟进程被杀。 */
  readonly interruptAt?: TransactionPhase
}

/** 模拟进程在事务中途被杀；不触发回滚，留给 `recover()`。 */
export class TransactionInterruptedError extends Error {
  /** 错误码，便于调用方识别中断而不是普通失败。 */
  readonly code = 'PLUGIN_TRANSACTION_INTERRUPTED'

  /**
   * @param name - 被中断的插件名。
   * @param phase - 中断点。
   */
  constructor(name: string, phase: TransactionPhase) {
    super(`plugin transaction for "${name}" was interrupted at phase "${phase}"`)
    this.name = 'TransactionInterruptedError'
  }
}

/** 一次恢复的结果。 */
export interface RecoveryOutcome {
  /** 插件名。 */
  readonly name: string
  /** 原事务动作。 */
  readonly action: 'install' | 'remove'
  /** 收敛方向：前滚完成或回滚到旧状态。 */
  readonly outcome: 'finalized' | 'rolled-back'
}

/** 事务日志；只在事务进行中存在。 */
interface TransactionJournal {
  /** 日志格式版本。 */
  readonly schemaVersion: typeof PLUGIN_LOCK_SCHEMA_VERSION
  /** 事务动作。 */
  readonly action: 'install' | 'remove'
  /** 插件名。 */
  readonly name: string
  /** 最近完成的阶段。 */
  phase: TransactionPhase
  /** live 目录。 */
  readonly destination: string
  /** 暂存目录；remove 事务为空串。 */
  readonly stageDir: string
  /** 旧版本回收目录。 */
  readonly backupDir: string
  /** 新锁条目；remove 事务没有。 */
  readonly newEntry?: LockedPlugin
  /** 旧锁条目；首次安装没有。 */
  readonly previous?: LockedPlugin
  /** 事务开始前 live 目录的内容哈希；没有 live 目录时没有。 */
  readonly previousLiveHash?: string
  /** 事务开始前的 disabled 列表。 */
  readonly disabledBefore: readonly string[]
  /** 事务完成后应写入的 disabled 列表。 */
  readonly disabledAfter: readonly string[]
}

/**
 * 判断目录里是否有一个带 `plugin.json` 的插件包。
 * @param directory - 目录绝对路径。
 * @returns 存在包清单文件时为 true。
 */
async function hasManifest(directory: string): Promise<boolean> {
  try {
    return (await stat(join(directory, 'plugin.json'))).isFile()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

/**
 * 判断路径是否存在（目录或文件）。
 * @param path - 路径。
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

/**
 * 把插件名转成临时目录名：scoped 名里的 `/` 不能出现在暂存区/回收站的单层
 * 目录名里。
 * @param name - 插件名。
 * @returns 可安全用作目录名的名字。
 */
function safeName(name: string): string {
  return name.replace(/[\\/]/g, '__')
}

/**
 * 删除 scoped 插件留下的空 `@scope` 目录；非空或不存在都保留。
 * @param home - harness home。
 * @param name - 插件名。
 */
async function pruneScopeDirectory(home: string, name: string): Promise<void> {
  if (!name.includes('/')) return
  const { pluginsDir } = pluginPaths(home)
  try {
    await rmdir(dirname(join(pluginsDir, name)))
  } catch {
    // 还有别的 scoped 插件：保留 scope 目录。
  }
}

/**
 * 把锁文件内容换成只读副本，供事务返回与比较。
 * @param plugins - name → 锁条目。
 * @returns 冻结的锁文件。
 */
function lockOf(plugins: Readonly<Record<string, LockedPlugin>>): PluginLockFile {
  return Object.freeze({ schemaVersion: PLUGIN_LOCK_SCHEMA_VERSION, plugins: Object.freeze({ ...plugins }) })
}

/**
 * 从工件身份构造锁条目。
 * @param artifact - 工件身份。
 * @param provenance - registry 来源；本地目录安装省略。
 * @returns 锁条目。
 */
function entryOf(artifact: PluginArtifact, provenance?: InstallProvenance): LockedPlugin {
  return Object.freeze({
    version: artifact.version,
    contentHash: artifact.contentHash,
    entry: artifact.entry,
    dependencies: artifact.dependencies,
    ...(provenance === undefined ? {} : { spec: provenance.spec }),
    ...(provenance?.integrity === undefined ? {} : { integrity: provenance.integrity }),
  })
}

/**
 * 比较两个锁条目是否指同一个工件。
 * @param left - 左条目或 undefined。
 * @param right - 右条目或 undefined。
 * @returns 同为 undefined 或 contentHash 相同时为 true。
 */
function sameEntry(left: LockedPlugin | undefined, right: LockedPlugin | undefined): boolean {
  return left?.contentHash === right?.contentHash
}

/**
 * 校验暂存目录的内容与计划中的工件一致。
 *
 * 这里重算暂存区哈希：源目录如果在 plan 之后被改动，复制出来的内容就与计划
 * 哈希不符，安装必须在进入 live 之前失败。
 * @param stageDir - 暂存目录。
 * @param artifact - 计划中的工件。
 * @returns 暂存区清单。
 */
async function verifyStaged(stageDir: string, artifact: PluginArtifact): Promise<PluginManifest> {
  const manifest = await readPackageManifest(stageDir, artifact.name)
  const mismatches: string[] = []
  if (manifest.name !== artifact.name) mismatches.push('name')
  if (manifest.version !== artifact.version) mismatches.push('version')
  if (manifest.entry !== artifact.entry) mismatches.push('entry')
  if (JSON.stringify(manifest.dependencies) !== JSON.stringify(artifact.dependencies)) mismatches.push('dependencies')
  if (JSON.stringify(manifest.permissions) !== JSON.stringify(artifact.permissions)) mismatches.push('permissions')
  if (manifest.description !== artifact.description) mismatches.push('description')
  if (mismatches.length > 0) {
    throw new Error(`plugin "${artifact.name}" changed after planning: ${mismatches.join(', ')} differs from the planned artifact`)
  }
  const contentHash = await computeContentHash(stageDir)
  if (contentHash !== artifact.contentHash) {
    throw new Error(
      `plugin "${artifact.name}" changed during staging: planned ${artifact.contentHash} but staged content is ${contentHash}`,
    )
  }
  return manifest
}

/**
 * 校验安装依赖：依赖必须已安装、版本满足范围，已进锁文件的依赖还要哈希一致。
 * @param home - harness home。
 * @param artifact - 待安装工件。
 * @param lock - 当前锁文件。
 */
async function verifyDependencies(home: string, artifact: PluginArtifact, lock: PluginLockFile): Promise<void> {
  const { pluginsDir } = pluginPaths(home)
  for (const [dependency, range] of Object.entries(artifact.dependencies)) {
    if (dependency === artifact.name) {
      throw new Error(`plugin "${artifact.name}" depends on itself`)
    }
    const liveDir = join(pluginsDir, dependency)
    let manifest: PluginManifest
    try {
      manifest = await readPackageManifest(liveDir, dependency)
    } catch (error) {
      throw new Error(
        `plugin "${artifact.name}" depends on "${dependency}", but the installed copy is not usable: `
        + `${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!satisfiesRange(manifest.version, range)) {
      throw new Error(`plugin "${artifact.name}" requires "${dependency}" ${range}, but ${manifest.version} is installed`)
    }
    const locked = lock.plugins[dependency]
    if (locked !== undefined) {
      const contentHash = await computeContentHash(liveDir)
      if (contentHash !== locked.contentHash) {
        throw new Error(
          `plugin "${artifact.name}" depends on "${dependency}", but its live content ${contentHash} does not match plugins.lock.json ${locked.contentHash}`,
        )
      }
    }
  }
}

/**
 * 读事务日志；不存在时返回 undefined。
 * @param home - harness home。
 * @returns 校验后的日志。
 */
async function readJournal(home: string): Promise<TransactionJournal | undefined> {
  const { journalFile } = pluginPaths(home)
  let text: string
  try {
    text = await readFile(journalFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`plugin install journal is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('plugin install journal must contain a JSON object')
  }
  const journal = raw as Partial<TransactionJournal>
  if (journal.schemaVersion !== PLUGIN_LOCK_SCHEMA_VERSION || (journal.action !== 'install' && journal.action !== 'remove')
    || typeof journal.name !== 'string' || typeof journal.destination !== 'string'
    || typeof journal.stageDir !== 'string' || typeof journal.backupDir !== 'string'
    || !Array.isArray(journal.disabledBefore) || !Array.isArray(journal.disabledAfter)) {
    throw new Error('plugin install journal has an invalid shape')
  }
  return journal as TransactionJournal
}

/**
 * 原子写事务日志。
 * @param home - harness home。
 * @param journal - 日志内容。
 */
async function writeJournal(home: string, journal: TransactionJournal): Promise<void> {
  const { journalFile, pluginsDir } = pluginPaths(home)
  await mkdir(pluginsDir, { recursive: true })
  await writeFileAtomic(journalFile, `${JSON.stringify(journal, null, 2)}\n`, { permissions: 0o600 })
}

/**
 * 推进事务阶段：先落日志，再执行测试注入，最后在注入点中断时抛专用错误。
 * @param home - harness home。
 * @param journal - 日志内容（就地更新）。
 * @param phase - 新阶段。
 * @param options - 测试注入点。
 */
async function reachPhase(
  home: string,
  journal: TransactionJournal,
  phase: TransactionPhase,
  options: TransactionOptions | undefined,
): Promise<void> {
  journal.phase = phase
  await writeJournal(home, journal)
  if (options?.interruptAt === phase) throw new TransactionInterruptedError(journal.name, phase)
  await options?.onPhase?.(phase)
}

/**
 * 清理暂存区与回收站的全部临时目录。
 * @param home - harness home。
 */
async function cleanupTransient(home: string): Promise<void> {
  const { stagingDir, trashDir } = pluginPaths(home)
  await rm(stagingDir, { recursive: true, force: true })
  await rm(trashDir, { recursive: true, force: true })
}

/**
 * 回滚一笔事务：恢复旧 live 目录、旧锁条目与旧 disabled 列表。
 * @param home - harness home。
 * @param journal - 事务日志；缺省时从磁盘读。
 */
async function rollbackLocked(home: string, journal?: TransactionJournal): Promise<void> {
  const current = journal ?? await readJournal(home)
  if (current === undefined) return
  const { destination, stageDir, backupDir } = current
  const { journalFile } = pluginPaths(home)
  if (current.action === 'install') {
    if (await pathExists(destination)) {
      // 与事务前 live 哈希一致的是旧目录，必须保留；其它内容都是本事务放进去的。
      let keepPrevious = false
      if (current.previousLiveHash !== undefined) {
        try {
          keepPrevious = (await computeContentHash(destination)) === current.previousLiveHash
        } catch {
          keepPrevious = false
        }
      }
      if (!keepPrevious) await rm(destination, { recursive: true, force: true })
    }
    if (await pathExists(backupDir)) {
      if (await pathExists(destination)) await rm(destination, { recursive: true, force: true })
      await rename(backupDir, destination)
    }
    if (stageDir !== '') await rm(stageDir, { recursive: true, force: true })
    await pruneScopeDirectory(home, current.name)
  } else {
    // 卸载回滚：live 被移走但锁条目还在时，把备份放回去。
    if (!(await pathExists(destination)) && await pathExists(backupDir)) {
      await rename(backupDir, destination)
    } else {
      await rm(backupDir, { recursive: true, force: true })
    }
    if (stageDir !== '') await rm(stageDir, { recursive: true, force: true })
    await pruneScopeDirectory(home, current.name)
  }
  const lock = await readPluginLockFile(home)
  const currentEntry = lock.plugins[current.name]
  const plugins: Record<string, LockedPlugin> = { ...lock.plugins }
  if (current.previous === undefined) delete plugins[current.name]
  else plugins[current.name] = current.previous
  // 只在锁真的被改过时才重写：dev 目录安装失败不该凭空生成锁文件。
  if (current.previous === undefined ? currentEntry !== undefined : !sameEntry(currentEntry, current.previous)) {
    await writePluginLockFile(home, lockOf(plugins))
  }
  await writeDisabledList(home, current.disabledBefore)
  await rm(journalFile, { force: true })
  await cleanupTransient(home)
}

/**
 * 前滚一笔已提交的事务：确保新工件与锁条目落地、旧版本与临时目录清理。
 * @param home - harness home。
 * @param journal - 事务日志。
 */
async function finalizeLocked(home: string, journal: TransactionJournal): Promise<void> {
  const { journalFile } = pluginPaths(home)
  if (journal.action === 'remove') {
    await rm(journal.destination, { recursive: true, force: true })
    await rm(journal.backupDir, { recursive: true, force: true })
    await pruneScopeDirectory(home, journal.name)
    if (journal.previous !== undefined) {
      const lock = await readPluginLockFile(home)
      const plugins: Record<string, LockedPlugin> = { ...lock.plugins }
      delete plugins[journal.name]
      await writePluginLockFile(home, lockOf(plugins))
    }
  } else {
    if (!(await pathExists(journal.destination))) {
      if (journal.stageDir !== '' && await pathExists(journal.stageDir)) {
        await rename(journal.stageDir, journal.destination)
      } else {
        throw new Error(`cannot finalize plugin "${journal.name}" install: live directory "${journal.destination}" is missing`)
      }
    }
    if (journal.newEntry !== undefined) {
      const lock = await readPluginLockFile(home)
      if (!sameEntry(lock.plugins[journal.name], journal.newEntry)) {
        await writePluginLockFile(home, lockOf({ ...lock.plugins, [journal.name]: journal.newEntry }))
      }
    }
    await rm(journal.backupDir, { recursive: true, force: true })
    if (journal.stageDir !== '') await rm(journal.stageDir, { recursive: true, force: true })
  }
  await writeDisabledList(home, journal.disabledAfter)
  await rm(journalFile, { force: true })
  await cleanupTransient(home)
}

/**
 * 在事务锁内收敛上一次未完成的事务，然后清掉残留的暂存/回收目录。
 * @param home - harness home。
 * @returns 收敛结果；没有未完成事务时为空。
 */
async function recoverLocked(home: string): Promise<RecoveryOutcome[]> {
  const journal = await readJournal(home)
  const outcomes: RecoveryOutcome[] = []
  if (journal !== undefined) {
    const lock = await readPluginLockFile(home)
    const currentEntry = lock.plugins[journal.name]
    // 提交点是锁文件：install 看新哈希是否已入锁；remove 只有在旧条目进了锁
    // 文件时才用“锁里已无该条目”判定，dev 目录的卸载没有锁条目可等，以
    // committed 阶段作为提交点。
    const committed = journal.action === 'remove'
      ? (journal.previous === undefined ? journal.phase === 'committed' : currentEntry === undefined)
      : journal.newEntry !== undefined && currentEntry?.contentHash === journal.newEntry.contentHash
    if (committed) await finalizeLocked(home, journal)
    else await rollbackLocked(home, journal)
    outcomes.push({ name: journal.name, action: journal.action, outcome: committed ? 'finalized' : 'rolled-back' })
  }
  await cleanupTransient(home)
  return outcomes
}

/**
 * 计算安装计划：读源目录工件，对比当前 live 与锁文件，决定 install / upgrade /
 * downgrade / replace / noop。只读，不修改 home。
 * @param home - harness home。
 * @param sourceDir - 含 `plugin.json` 的源目录。
 * @param options - `replace` 允许覆盖已安装版本。
 * @returns 安装计划。
 */
export async function planInstall(
  home: string,
  sourceDir: string,
  options: InstallOptions = {},
): Promise<InstallPlan> {
  const artifact = await readArtifact(sourceDir)
  const { pluginsDir } = pluginPaths(home)
  const lock = await readPluginLockFile(home)
  const previous = lock.plugins[artifact.name]
  const destination = join(pluginsDir, artifact.name)
  const hadLive = await hasManifest(destination)
  if (!hadLive && await pathExists(destination)) {
    throw new Error(`plugin destination "${destination}" already exists but is not a plugin package; remove it first`)
  }
  const installed = previous !== undefined || hadLive
  const replace = options.replace === true
  const upsert = options.upsert === true
  if (installed && !replace && !upsert) {
    throw new Error(`plugin "${artifact.name}" is already installed at "${destination}"`)
  }
  if (!installed && replace && !upsert) {
    throw new Error(`plugin "${artifact.name}" is not installed at "${destination}"; use install()`)
  }
  let action: InstallAction = 'install'
  if (installed) {
    if (previous?.contentHash === artifact.contentHash) action = 'noop'
    else if (previous === undefined) action = 'replace'
    else action = compareInstalledVersion(previous.version, artifact.version)
  }
  return Object.freeze({
    action,
    artifact,
    sourceDir,
    destination,
    hadLive,
    ...(previous === undefined ? {} : { previous }),
    ...(options.provenance === undefined ? {} : { provenance: options.provenance }),
  })
}

/**
 * 按版本比较给出升级/降级/同版本替换。
 * @param installedVersion - 已安装版本。
 * @param nextVersion - 待安装版本。
 * @returns 动作。
 */
function compareInstalledVersion(installedVersion: string, nextVersion: string): InstallAction {
  const left = parseSemver(installedVersion)
  const right = parseSemver(nextVersion)
  if (left === undefined || right === undefined) return 'replace'
  const difference = compareSemver(right, left)
  if (difference > 0) return 'upgrade'
  if (difference < 0) return 'downgrade'
  return 'replace'
}

/**
 * 执行一次安装事务。
 *
 * 同一时间只有一个事务（home 级事务锁）。失败时自动回滚到事务前状态；中断
 * （`interruptAt`）保留事务日志，由下一次 `recover()` 收敛。
 * @param home - harness home。
 * @param plan - `planInstall()` 的结果。
 * @param options - 测试注入点。
 * @returns 安装后的锁条目。
 */
export async function executeInstall(
  home: string,
  plan: InstallPlan,
  options?: TransactionOptions,
): Promise<LockedPlugin> {
  const paths = pluginPaths(home)
  await mkdir(paths.pluginsDir, { recursive: true })
  return await withFileLock(paths.lockFile, { waitMs: LOCK_WAIT_MS }, async () => {
    await recoverLocked(home)
    try {
      if (plan.action === 'noop') {
        const lock = await readPluginLockFile(home)
        const current = lock.plugins[plan.artifact.name]
        if (current === undefined) {
          throw new Error(`plugin "${plan.artifact.name}" is not installed in plugins.lock.json`)
        }
        if (!(await hasManifest(join(paths.pluginsDir, plan.artifact.name)))) {
          throw new Error(`installed plugin "${plan.artifact.name}" is missing from "${paths.pluginsDir}"`)
        }
        const contentHash = await computeContentHash(join(paths.pluginsDir, plan.artifact.name))
        if (contentHash !== current.contentHash) {
          throw new Error(
            `installed plugin "${plan.artifact.name}" content ${contentHash} does not match plugins.lock.json ${current.contentHash}`,
          )
        }
        return current
      }
      return await installLocked(home, plan, options)
    } catch (error) {
      if (error instanceof TransactionInterruptedError) throw error
      try {
        await rollbackLocked(home)
      } catch (rollbackError) {
        throw new Error(
          `plugin "${plan.artifact.name}" install failed and rollback also failed: `
          + `${error instanceof Error ? error.message : String(error)}; ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        )
      }
      throw error
    }
  })
}

/**
 * 在事务锁内执行安装的主体步骤。
 * @param home - harness home。
 * @param plan - 安装计划。
 * @param options - 测试注入点。
 * @returns 新锁条目。
 */
async function installLocked(home: string, plan: InstallPlan, options: TransactionOptions | undefined): Promise<LockedPlugin> {
  const paths = pluginPaths(home)
  const name = plan.artifact.name
  const lockBefore = await readPluginLockFile(home)
  const disabledBefore = await readDisabledList(home)
  // 计划之后 live 可能变化；状态与计划不一致时失败，避免覆盖别人的安装。
  const currentPrevious = lockBefore.plugins[name]
  if (!sameEntry(currentPrevious, plan.previous) || (await hasManifest(plan.destination)) !== plan.hadLive) {
    throw new Error(`plugin "${name}" changed while the install was being planned; retry`)
  }
  let previousLiveHash: string | undefined
  if (plan.hadLive) {
    previousLiveHash = await computeContentHash(plan.destination)
    if (currentPrevious !== undefined && previousLiveHash !== currentPrevious.contentHash) {
      throw new Error(
        `installed plugin "${name}" content ${previousLiveHash} does not match plugins.lock.json ${currentPrevious.contentHash}; repair or remove it first`,
      )
    }
  }
  await verifyDependencies(home, plan.artifact, lockBefore)
  const stageDir = join(paths.stagingDir, `${safeName(name)}-${randomUUID()}`)
  const backupDir = join(paths.trashDir, `${safeName(name)}-${randomUUID()}`)
  const newEntry = entryOf(plan.artifact, plan.provenance)
  const journal: TransactionJournal = {
    schemaVersion: PLUGIN_LOCK_SCHEMA_VERSION,
    action: 'install',
    name,
    phase: 'planned',
    destination: plan.destination,
    stageDir,
    backupDir,
    newEntry,
    ...(plan.previous === undefined ? {} : { previous: plan.previous }),
    ...(previousLiveHash === undefined ? {} : { previousLiveHash }),
    disabledBefore,
    disabledAfter: disabledBefore.filter((candidate) => candidate !== name),
  }
  await reachPhase(home, journal, 'planned', options)
  await mkdir(paths.stagingDir, { recursive: true })
  await mkdir(paths.trashDir, { recursive: true })
  await cp(plan.sourceDir, stageDir, { recursive: true })
  await reachPhase(home, journal, 'staged', options)
  await verifyStaged(stageDir, plan.artifact)
  await reachPhase(home, journal, 'verified', options)
  if (plan.hadLive) await rename(plan.destination, backupDir)
  await reachPhase(home, journal, 'backed-up', options)
  // scoped 插件落到 `<plugins>/@scope/name`；激活前保证 scope 目录存在。
  await mkdir(dirname(plan.destination), { recursive: true })
  await rename(stageDir, plan.destination)
  await reachPhase(home, journal, 'activated', options)
  await writePluginLockFile(home, lockOf({ ...lockBefore.plugins, [name]: newEntry }))
  await reachPhase(home, journal, 'committed', options)
  await mutateDisabledList(home, (disabled) => { disabled.delete(name) })
  await rm(backupDir, { recursive: true, force: true })
  await rm(paths.journalFile, { force: true })
  await cleanupTransient(home)
  return newEntry
}

/**
 * 执行一次卸载事务：旧工件先移到回收站，锁条目删除是提交点。
 * @param home - harness home。
 * @param name - 插件名。
 * @param options - 测试注入点。
 * @returns 删掉了已安装包时为 true；不存在的包返回 false。
 */
export async function executeRemove(
  home: string,
  name: string,
  options?: TransactionOptions,
): Promise<boolean> {
  const paths = pluginPaths(home)
  await mkdir(paths.pluginsDir, { recursive: true })
  return await withFileLock(paths.lockFile, { waitMs: LOCK_WAIT_MS }, async () => {
    await recoverLocked(home)
    const lock = await readPluginLockFile(home)
    const previous = lock.plugins[name]
    const destination = join(paths.pluginsDir, name)
    const hadLive = await hasManifest(destination)
    if (previous === undefined && !hadLive) return false
    const disabledBefore = await readDisabledList(home)
    const journal: TransactionJournal = {
      schemaVersion: PLUGIN_LOCK_SCHEMA_VERSION,
      action: 'remove',
      name,
      phase: 'planned',
      destination,
      stageDir: '',
      backupDir: join(paths.trashDir, `${safeName(name)}-${randomUUID()}`),
      ...(previous === undefined ? {} : { previous }),
      disabledBefore,
      disabledAfter: disabledBefore.filter((candidate) => candidate !== name),
    }
    try {
      await reachPhase(home, journal, 'planned', options)
      if (hadLive) {
        await mkdir(paths.trashDir, { recursive: true })
        await rename(destination, journal.backupDir)
      }
      await reachPhase(home, journal, 'backed-up', options)
      if (previous !== undefined) {
        const plugins: Record<string, LockedPlugin> = { ...lock.plugins }
        delete plugins[name]
        await writePluginLockFile(home, lockOf(plugins))
      }
      await reachPhase(home, journal, 'committed', options)
      await mutateDisabledList(home, (disabled) => { disabled.delete(name) })
      await rm(journal.backupDir, { recursive: true, force: true })
      await pruneScopeDirectory(home, name)
      await rm(paths.journalFile, { force: true })
      await cleanupTransient(home)
      return true
    } catch (error) {
      if (error instanceof TransactionInterruptedError) throw error
      await rollbackLocked(home)
      throw error
    }
  })
}

/**
 * 收敛未完成的插件事务并清理临时目录；宿主 `load()` 与安装流程开始时调用。
 * @param home - harness home。
 * @returns 每个被收敛的事务。
 */
export async function recoverPluginTransactions(home: string): Promise<RecoveryOutcome[]> {
  const paths = pluginPaths(home)
  await mkdir(paths.pluginsDir, { recursive: true })
  return await withFileLock(paths.lockFile, { waitMs: LOCK_WAIT_MS }, async () => await recoverLocked(home))
}
