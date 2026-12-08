/**
 * capability handler 的执行边界：文件能力在受限子进程里执行。
 *
 * Windows 上先用 AppContainer 建进程边界，再叠加 Node 权限模型：
 *
 * - AppContainer（无 internetClient capability）由 OS 阻断出站网络，包括 loopback，
 *   文件访问按 package SID 的 ACL 判定；只给这次调用复制出来的临时目录授权，
 *   所以 home、records 与仓库其它文件都读不到。
 * - Node 权限模型再收一层读范围：只允许读临时目录（capability 内容与 runner），
 *   没有 `--allow-fs-write`，也没有 `--allow-child-process` / `--allow-worker`，
 *   写入、spawn、worker、addon、WASI 都由 Node 拒绝。
 * - 启动器把 handler 放进 KILL_ON_JOB_CLOSE 的 Job Object；宿主超时 kill 启动器时
 *   Job 关闭，handler 一起结束，不留孤儿。
 *
 * 非 Windows 平台没有 AppContainer，只有 Node 权限模型：读、写、spawn、worker
 * 仍被限制，但 Node 22 的权限模型没有网络维度，出站网络无法在这里阻断。
 * 这是如实报告的缺口，不拿 monkey-patch 冒充 OS 隔离。
 *
 * 内置能力（dir 为空）仍是宿主内函数，不经过这里。
 *
 * @module @new-harness/capability-runtime/executor
 */

import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HandlerResult } from './index.ts'

/** 一次文件能力 handler 的调用。 */
export interface HandlerRunRequest {
  /** 能力包目录。 */
  readonly dir: string
  /** action id。 */
  readonly actionId: string
  /** 已校验参数。 */
  readonly args: Record<string, unknown>
  /** 调用前读到的状态值。 */
  readonly state: unknown
  /** 超时毫秒；到点 kill 子进程。 */
  readonly timeoutMs: number
}

/** handler 执行失败。 */
export class HandlerRunError extends Error {
  /** 失败码：timeout / denied / failed。 */
  readonly code: 'timeout' | 'denied' | 'failed'

  /**
   * @param code - 失败码。
   * @param message - 原因。
   */
  constructor(code: 'timeout' | 'denied' | 'failed', message: string) {
    super(message)
    this.name = 'HandlerRunError'
    this.code = code
  }
}

/** runner 脚本路径。 */
const RUNNER = fileURLToPath(new URL('./handler-runner.mjs', import.meta.url))
/** AppContainer 启动器的 C# 源。 */
const HOST_SOURCE = fileURLToPath(new URL('./isolation/AppContainerHost.cs', import.meta.url))
/** AppContainer 启动器的构建脚本。 */
const HOST_BUILD = fileURLToPath(new URL('./isolation/build-appcontainer-host.ps1', import.meta.url))
/** 启动器缓存目录：编译一次，之后直接 spawn exe。 */
const HOST_CACHE = join(tmpdir(), 'new-harness-capability-isolation')
/** AppContainer profile 名；SID 由名字派生，跨进程稳定。 */
const PROFILE_NAME = 'new-harness.capability-handler'

/** Windows 侧的隔离先决条件。 */
interface WindowsIsolation {
  /** 启动器 exe。 */
  readonly executable: string
  /** AppContainer package SID。 */
  readonly sid: string
}

/** 启动器准备结果；失败后清空，下一次调用重试。 */
let windowsIsolation: Promise<WindowsIsolation> | undefined

/** 按源码内容哈希缓存的启动器路径。 */
let hostExecutable: Promise<string> | undefined

/**
 * 在受限子进程里跑一个文件能力 handler。
 * @param request - 调用输入。
 * @returns handler 的结果。
 */
export async function runHandler(request: HandlerRunRequest): Promise<HandlerResult> {
  if (process.platform === 'win32') return await runWindowsHandler(request)
  return await runNodeOnlyHandler(request)
}

/**
 * 跑一个带超时的子进程：写一次 stdin、收 stdout/stderr、到点 kill，最后清理。
 * @param plan - 要启动的命令。
 * @param request - 调用输入（决定超时与 payload）。
 * @param cleanup - 子进程结束后调用的清理函数。
 * @returns handler 的结果。
 */
async function runChild(
  plan: { readonly command: string; readonly args: readonly string[]; readonly cwd: string },
  request: HandlerRunRequest,
  cleanup: () => Promise<void>,
): Promise<HandlerResult> {
  const child = spawn(plan.command, plan.args, {
    cwd: plan.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const payload = JSON.stringify({
    actionId: request.actionId,
    args: request.args,
    state: request.state,
  })

  let stdout = ''
  let stderr = ''
  let stdinError: Error | undefined
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => { stdout += chunk })
  child.stderr.on('data', (chunk: string) => { stderr += chunk })
  // handler 可能在读完 stdin 前退出；EPIPE 不能让宿主进程崩掉，失败留给 close 报告。
  child.stdin.on('error', (error: Error) => { stdinError = error })

  const closed = new Promise<void>((resolve) => {
    child.once('close', () => resolve())
    child.once('error', () => resolve())
  })

  const result = new Promise<HandlerResult>((resolve, reject) => {
    child.on('error', (error) => reject(new HandlerRunError('failed', error.message)))
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new HandlerRunError('failed', stderr.trim() || stdinError?.message || `handler exited with code ${String(code)}`))
        return
      }
      try {
        const parsed = JSON.parse(stdout) as { ok?: boolean; result?: unknown; error?: string }
        if (parsed.ok !== true || parsed.result === undefined) {
          reject(new HandlerRunError('failed', parsed.error ?? 'handler returned no result'))
          return
        }
        const value = parsed.result as Partial<HandlerResult>
        if (typeof value.receipt !== 'string') {
          reject(new HandlerRunError('failed', 'handler result has no receipt'))
          return
        }
        resolve(value as HandlerResult)
      } catch (error) {
        reject(new HandlerRunError('failed', `handler output is not JSON: ${error instanceof Error ? error.message : String(error)}`))
      }
    })
  })

  const timeout = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new HandlerRunError('timeout', `handler exceeded ${request.timeoutMs}ms`))
    }, request.timeoutMs)
    child.on('close', () => clearTimeout(timer))
  })

  try {
    child.stdin.end(payload)
    return await Promise.race([result, timeout])
  } finally {
    child.kill('SIGKILL')
    await Promise.race([closed, delay(2_000)])
    await cleanup()
  }
}

/**
 * Windows：AppContainer + Node 权限模型 + Job Object。
 * @param request - 调用输入。
 * @returns handler 的结果。
 */
async function runWindowsHandler(request: HandlerRunRequest): Promise<HandlerResult> {
  const isolation = await windowsIsolationFor()
  const runDir = await mkdtemp(join(tmpdir(), 'new-harness-handler-'))
  let cleaned = false
  const cleanup = async (): Promise<void> => {
    if (cleaned) return
    cleaned = true
    await removeQuietly(runDir, 'handler 临时目录')
  }
  try {
    // handler 只看到这次复制出来的副本；仓库与 home 都不在它的可读范围里。
    await cp(request.dir, join(runDir, 'pkg'), { recursive: true })
    await cp(RUNNER, join(runDir, 'runner.mjs'))
    await grantAppContainerRead(runDir, isolation.sid)
    return await runChild({
      command: isolation.executable,
      args: [
        '--run',
        isolation.sid,
        runDir,
        process.execPath,
        // AppContainer 里 Node 的入口 realpath 会去 lstat 盘根，没有权限；
        // 这两个开关让入口解析不再 realpath，从而能在容器里启动。
        '--preserve-symlinks',
        '--preserve-symlinks-main',
        '--permission',
        `--allow-fs-read=${runDir}`,
        '--no-warnings',
        join(runDir, 'runner.mjs'),
        join(runDir, 'pkg', 'server.mjs'),
      ],
      cwd: runDir,
    }, request, cleanup)
  } catch (error) {
    await cleanup()
    if (error instanceof HandlerRunError) throw error
    throw new HandlerRunError('failed', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 非 Windows：只有 Node 权限模型（无网络维度）。
 * @param request - 调用输入。
 * @returns handler 的结果。
 */
async function runNodeOnlyHandler(request: HandlerRunRequest): Promise<HandlerResult> {
  return await runChild({
    command: process.execPath,
    args: [
      '--permission',
      `--allow-fs-read=${request.dir}`,
      `--allow-fs-read=${RUNNER}`,
      '--no-warnings',
      RUNNER,
      join(request.dir, 'server.mjs'),
    ],
    cwd: request.dir,
  }, request, async () => undefined)
}

/**
 * 准备 Windows 隔离：编译启动器、建/取 AppContainer profile。
 * 准备失败时按 denied 失败关闭，不退化成无隔离执行。
 * @returns 启动器与 SID。
 */
async function windowsIsolationFor(): Promise<WindowsIsolation> {
  windowsIsolation ??= (async () => {
    const executable = await hostExecutableFor()
    const { stdout } = await execFileText(executable, ['--ensure-profile', PROFILE_NAME], 30_000)
    const sid = stdout.trim()
    if (!/^S-1-15-2(?:-\d+){7}$/.test(sid)) {
      throw new Error(`AppContainer profile returned an unexpected SID: ${JSON.stringify(sid)}`)
    }
    return { executable, sid }
  })()
  try {
    return await windowsIsolation
  } catch (error) {
    windowsIsolation = undefined
    throw new HandlerRunError('denied', `Windows AppContainer isolation is unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 取启动器路径：源码内容哈希进文件名，C# 改动不会命中旧产物。
 * @returns 启动器 exe 路径。
 */
async function hostExecutableFor(): Promise<string> {
  hostExecutable ??= (async () => {
    const source = await readFile(HOST_SOURCE, 'utf8')
    const digest = createHash('sha256').update(source).digest('hex').slice(0, 12)
    const executable = join(HOST_CACHE, `appcontainer-host-${digest}.exe`)
    if (!await pathExists(executable)) await compileHost(executable)
    return executable
  })()
  try {
    return await hostExecutable
  } catch (error) {
    hostExecutable = undefined
    throw error
  }
}

/**
 * 编译启动器；并发进程编译同一产物时先落盘者生效。
 * @param executable - 目标 exe。
 */
async function compileHost(executable: string): Promise<void> {
  await mkdir(HOST_CACHE, { recursive: true })
  const temporary = `${executable}.${String(process.pid)}.tmp.exe`
  try {
    await execFileText('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      HOST_BUILD,
      '-Source',
      HOST_SOURCE,
      '-Output',
      temporary,
    ], 120_000)
    try {
      await rename(temporary, executable)
    } catch (error) {
      // 另一个进程可能已经编译好同一路径；有产物就用，没有才是真失败。
      if (!await pathExists(executable)) throw error
      await removeQuietly(temporary, '并发编译产物')
    }
  } finally {
    if (await pathExists(temporary)) await removeQuietly(temporary, '编译临时产物')
  }
}

/**
 * 只给这次调用的临时目录授权：目录本身 RX，子项继承 OI/CI RX。
 * @param dir - 临时目录。
 * @param sid - AppContainer package SID。
 */
async function grantAppContainerRead(dir: string, sid: string): Promise<void> {
  try {
    await execFileText('icacls', [dir, '/grant', `*${sid}:(RX)`, `*${sid}:(OI)(CI)(RX)`], 30_000)
  } catch (error) {
    throw new HandlerRunError('denied', `cannot grant AppContainer read access to "${dir}": ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 执行一个命令并收集文本输出。
 * @param file - 可执行文件。
 * @param args - 参数。
 * @param timeout - 超时毫秒。
 * @returns stdout/stderr。
 */
function execFileText(file: string, args: readonly string[], timeout: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(`${file} failed: ${stderr.trim() || error.message}`))
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

/**
 * 判断路径是否存在。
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
 * 宿主超时后的清理等待。
 * @param milliseconds - 毫秒。
 */
async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/**
 * 尽力删除临时文件/目录；失败写一条 warning，不掩盖 handler 的结果。
 * @param path - 要删除的路径。
 * @param reason - 删除原因，进 warning。
 */
async function removeQuietly(path: string, reason: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true })
  } catch (error) {
    process.emitWarning(`cannot remove ${reason} "${path}": ${error instanceof Error ? error.message : String(error)}`)
  }
}
