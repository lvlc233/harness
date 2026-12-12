/**
 * 原子文件替换与跨进程写锁。
 *
 * `writeFileAtomic` 先用同目录、随机后缀的 `wx` 临时文件写入，再 rename 到目标
 * 位置：读取方只会看到旧内容或完整的新内容，临时路径上的预埋符号链接不会被
 * 跟随。Windows 的瞬时替换错误（EACCES/EBUSY/EPERM）做有界指数退避重试；任何
 * 剩余失败都会清理临时文件并保持目标不变。
 *
 * `withFileLock` 用同目录的 `<path>.lock`（内容 `<pid>\n`）串行化跨进程
 * 读-修改-写；竞争者指数退避，`waitMs` 后超时失败。只有记录中的 PID 已被确认
 * 不存在时才接管，锁记录损坏/为空/PID 看似存活时都只等待，不误删。释放与接管
 * 的删除失败都会抛出（除非给了 `onReleaseError`）：锁留在盘上而持有者又活着，
 * 比一次明确的报错更难查。
 *
 * 本包不做 `fsync`：它保证替换的原子可见性，不保证崩溃持久性。
 *
 * @module @new-harness/atomic-write
 */

import { mkdir, open, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

/** `writeFileAtomic()` 的选项。 */
export interface AtomicWriteOptions {
  /** 新 inode 的权限位（例如 `0o600`）；必填，让权限决策在每个调用点可见。 */
  readonly permissions: number
}

/** `withFileLock()` 的选项。 */
export interface FileLockOptions {
  /** 获取锁的最长等待时间（毫秒）；默认 2000。 */
  readonly waitMs?: number
  /**
   * 释放锁失败时的接管方。
   *
   * 给了它，`withFileLock` 不再因为释放失败而抛：操作结果原样返回（操作本身
   * 失败照常抛），释放失败交给回调。提交端口需要这个——写入已经成功时，锁文件
   * 残留是独立事件，不能让调用方以为这次写入没发生。
   */
  readonly onReleaseError?: (error: Error) => void
}

/** 默认锁等待时间。 */
const DEFAULT_WAIT_MS = 2_000

/** Windows 瞬时替换错误。 */
const TRANSIENT_REPLACE_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM'])

/** Windows 重试次数上限。 */
const MAX_REPLACE_RETRIES = 12

/** 初始重试延迟（毫秒）。 */
const INITIAL_RETRY_MS = 10

/** 单次替换重试延迟上限（毫秒）；总等待有界，约 1 秒。 */
const MAX_RETRY_MS = 100

/** 锁重试的退避上限（毫秒）。 */
const MAX_LOCK_DELAY_MS = 250

/**
 * 延时。
 * @param ms - 毫秒。
 */
async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 原子替换文件。
 *
 * @param path - 目标文件的绝对或相对路径。
 * @param data - 字符串或字节数组（含 Buffer）。
 * @param options - 新文件的权限位。
 */
export async function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions,
): Promise<void> {
  if (!Number.isInteger(options.permissions) || options.permissions < 0 || options.permissions > 0o777) {
    throw new Error('writeFileAtomic permissions must be an integer between 0 and 0o777')
  }
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  const temp = join(directory, `.${basename(path)}.tmp-${randomUUID()}`)
  let renamed = false
  try {
    // `wx` 是安全边界：若临时路径上已被预埋符号链接，打开会失败而不是跟随。
    const handle = await open(temp, 'wx', options.permissions)
    try {
      await handle.writeFile(data)
    } finally {
      await handle.close()
    }
    await renameWithRetry(temp, path)
    renamed = true
  } finally {
    if (!renamed) await rm(temp, { force: true }).catch(() => {})
  }
}

/**
 * rename，并在 Windows 上对瞬时错误做有界指数退避。
 * @param from - 临时文件。
 * @param to - 目标文件。
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || code === undefined || !TRANSIENT_REPLACE_ERRORS.has(code) || attempt >= MAX_REPLACE_RETRIES) {
        throw error
      }
      await delay(Math.min(INITIAL_RETRY_MS * 2 ** attempt, MAX_RETRY_MS))
    }
  }
}

/**
 * 在跨进程写锁内运行一个读-修改-写操作。
 *
 * @param path - 被保护的文件路径；锁文件是同目录的 `<path>.lock`。
 * @param options - 等待上限。
 * @param fn - 持锁期间执行的操作。
 * @returns 操作结果。
 */
export async function withFileLock<T>(
  path: string,
  options: FileLockOptions,
  fn: () => T | Promise<T>,
): Promise<T> {
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error('withFileLock waitMs must be a non-negative number')
  const lockPath = `${path}.lock`
  const directory = dirname(path)
  try {
    const info = await stat(directory)
    if (!info.isDirectory()) throw new Error('not a directory')
  } catch (error) {
    throw new Error(`file lock parent directory does not exist: ${directory} (${error instanceof Error ? error.message : String(error)})`)
  }
  const deadline = Date.now() + waitMs
  let lockDelay = INITIAL_RETRY_MS
  let lastHolderPid: number | undefined
  for (;;) {
    try {
      await acquire(lockPath)
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const lockExists = code === 'ENOENT' ? false : await exists(lockPath)
      const contended = code === 'EEXIST'
        || (process.platform === 'win32' && code === 'EPERM' && lockExists)
        || (code === 'ENOENT' && !lockExists)
      if (!contended) throw error
    }
    // 记录最近一次成功读到的持有者：Windows 上超时瞬间的读取可能被共享冲突
    // 挡住，错误信息仍应能点名持锁 PID。
    const seen = await readHolder(lockPath)
    if (seen !== undefined) lastHolderPid = seen
    // 已存在：只有确认持有者 PID 已退出才接管；否则按指数退避等待。
    if (await tryTakeover(lockPath)) {
      lockDelay = INITIAL_RETRY_MS
      continue
    }
    if (Date.now() >= deadline) {
      const holder = await readHolder(lockPath) ?? lastHolderPid
      throw new Error(
        `file lock timeout after ${waitMs}ms: ${lockPath}${holder === undefined ? '' : ` (held by pid ${holder})`}`,
      )
    }
    await delay(Math.min(lockDelay, Math.max(1, deadline - Date.now())))
    lockDelay = Math.min(lockDelay * 2, MAX_LOCK_DELAY_MS)
  }
  let operationFailure: { error: unknown } | undefined
  let result: T | undefined
  try {
    result = await fn()
  } catch (error) {
    operationFailure = { error }
  }
  // 释放与操作结果分开结算：操作成功时释放失败本身就是失败；操作已经失败时两个
  // 原因都要留下，不能用一个盖掉另一个。给了 onReleaseError 时释放失败交给它，
  // 操作结果不受影响。
  try {
    await release(lockPath)
  } catch (releaseError) {
    const normalized = releaseError instanceof Error ? releaseError : new Error(String(releaseError))
    if (options.onReleaseError !== undefined) {
      options.onReleaseError(normalized)
    } else if (operationFailure === undefined) {
      throw normalized
    } else {
      throw new AggregateError(
        [operationFailure.error, normalized],
        `file lock release failed after the locked operation failed: ${lockPath}`,
      )
    }
  }
  if (operationFailure !== undefined) throw operationFailure.error
  return result as T
}

/**
 * 以独占创建获得锁并写入 PID。
 * @param lockPath - 锁文件路径。
 */
async function acquire(lockPath: string): Promise<void> {
  const handle = await open(lockPath, 'wx', 0o600)
  try {
    await handle.writeFile(`${process.pid}\n`, 'utf8')
  } finally {
    await handle.close()
  }
}

/**
 * 释放自己持有的锁；记录已不是自己的 PID 时保留（可能已被接管/替换）。
 *
 * 删除失败必须让调用方知道：锁留在磁盘上、持有者又是本进程时，之后任何进程
 * （包括自己）都会把它当成活锁等待到超时——把它吞掉等于把一个可用目录永久
 * 锁死。锁文件已被别人删掉（ENOENT）不算失败。
 * @param lockPath - 锁文件路径。
 */
async function release(lockPath: string): Promise<void> {
  const holder = await readHolder(lockPath)
  if (holder === undefined || holder !== process.pid) return
  // 删除前再确认一次内容仍是自己的 PID，避免删掉后继者的锁。
  const again = await readHolder(lockPath)
  if (again !== process.pid) return
  try {
    await unlink(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error(`file lock release failed: ${lockPath}`, { cause: error })
  }
}

/**
 * 读锁记录里的持有者 PID。
 * @param lockPath - 锁文件路径。
 * @returns PID；记录缺失、为空或形状不对时为 undefined。
 */
async function readHolder(lockPath: string): Promise<number | undefined> {
  let text: string
  try {
    text = await readFile(lockPath, 'utf8')
  } catch {
    return undefined
  }
  const match = /^\s*(\d+)\s*$/.exec(text)
  if (match === null) return undefined
  const pid = Number(match[1])
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

/**
 * 判断路径是否存在。
 * @param path - 路径。
 * @returns 存在时为 true。
 */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * 判断 PID 是否仍然存在。
 * @param pid - 进程 id。
 * @returns `alive`/`dead`/`unknown`（EPERM 表示存在但不可探测）。
 */
function probePid(pid: number): 'alive' | 'dead' | 'unknown' {
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return 'dead'
    return 'unknown'
  }
}

/**
 * 尝试接管一个已退出 PID 留下的锁。
 *
 * 只有在重新读取的记录仍是同一个已退出 PID 时才删除；记录损坏、PID 存活或
 * PID 是自己时都不接管。删除失败不谎报成功：上层若拿到 `true` 就会立刻重试
 * `acquire()`，锁还在就只会空转到超时，再把「锁其实删不掉」说成「有人持锁」。
 * @param lockPath - 锁文件路径。
 * @returns 是否删除了死锁（调用方应立即重试）。
 */
async function tryTakeover(lockPath: string): Promise<boolean> {
  const first = await readFile(lockPath, 'utf8').catch(() => undefined)
  if (first === undefined) return false
  const match = /^\s*(\d+)\s*$/.exec(first)
  if (match === null) return false
  const pid = Number(match[1])
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false
  if (probePid(pid) !== 'dead') return false
  // 重新读取以确认没有在两次探测之间被替换；仍是同一记录且仍为死进程才删。
  const second = await readFile(lockPath, 'utf8').catch(() => undefined)
  if (second !== first) return false
  if (probePid(pid) !== 'dead') return false
  try {
    await unlink(lockPath)
  } catch (error) {
    // 别人先删掉了：目标已达成，照常重试。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw new Error(`stale file lock removal failed: ${lockPath} (holder pid ${pid} is gone)`, { cause: error })
  }
  return true
}
