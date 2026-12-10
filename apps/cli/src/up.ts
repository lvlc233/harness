/**
 * `new-harness up`：一条命令起整套产品。
 *
 * supervisor 拥有 world 指针并从 current release artifact 拉起 hostd，web 进程
 * 只伺服壳并把 `/api/*` 代理给 hostd。这里把两个入口作为子进程拉起：先看
 * `<home>/supervisor/supervisor.lock`，控制面没在这个 home 上跑才起 supervisor；
 * 再看 `--port`，端口上已经有服务在听就不再起第二份 web。两个子进程都由本进程
 * 管着，SIGINT/SIGTERM 时连同 supervisor 拉起的 hostd 一起按进程树收掉。
 *
 * 只拉起现成的入口，不构建 release artifact，也不读仓库根 `env` 里的 key：
 * 网关变量由调用方的进程环境提供。
 *
 * @module @new-harness/cli/up
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库里 supervisor 与控制面 CLI 的入口脚本。 */
const SUPERVISOR_ENTRY = fileURLToPath(new URL('../../supervisor/src/bin.ts', import.meta.url))

/** 仓库里 web 壳的入口脚本。 */
const WEB_ENTRY = fileURLToPath(new URL('../../web/src/bin.ts', import.meta.url))

/** supervisor 就绪时打印的第一行。 */
const SUPERVISOR_READY = /^new-harness supervisor {2}control \S+/

/** web 就绪时打印的第一行；括号里是真正可打开的地址。 */
const WEB_READY = /^new-harness web {2}(\S+)/

/** 先等入口按信号自己收尾的时间；超时才按进程树强制结束。 */
const STOP_GRACE_MS = 2_000

/** `up` 的选项；home 已由调用方解析成缺省的 base home。 */
export interface UpOptions {
  /** base home，`profiles/` 与 `supervisor/` 的容器。 */
  readonly home: string
  /** web 壳监听端口；0 表示由 web 自己挑。 */
  readonly port: number
  /** 地址就绪后是否打开默认浏览器。 */
  readonly browser: boolean
  /** 传给 web 的模型名。 */
  readonly model?: string
  /** 传给 supervisor 的控制面端口；省略时用 supervisor 自己的缺省。 */
  readonly controlPort?: number
  /** 传给 supervisor 的 hostd 端口；省略时用 supervisor 自己的缺省。 */
  readonly hostdPort?: number
}

/** 一个已拉起的入口。 */
interface StartedEntry {
  /** 子进程名，用于报错。 */
  readonly name: string
  /** 子进程。 */
  readonly child: ChildProcess
  /** 入口打印就绪行后 resolve 的地址（supervisor 不需要地址，只等它出现）。 */
  readonly ready: Promise<string>
}

/** 一个子进程的退出信息。 */
interface ChildExit {
  readonly name: string
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

/**
 * 探测端口上是否已经有服务在听。
 * @param port - 端口。
 * @returns 能建立 TCP 连接时为 true。
 */
function portListening(port: number): Promise<boolean> {
  return new Promise<boolean>((resolveListening) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolveListening(true)
    })
    socket.once('error', () => {
      socket.destroy()
      resolveListening(false)
    })
  })
}

/**
 * 读 supervisor 的单实例锁，判断控制面是否已经在这个 home 上跑。
 *
 * 锁文件里是持有进程 pid；持有者还活着就是已经在跑。坏锁不在这里猜，留给
 * supervisor 启动时自己按 `state-invalid` 报错。
 * @param home - base home。
 * @returns 控制面在跑时为 true。
 */
async function supervisorRunning(home: string): Promise<boolean> {
  const text = await readFile(join(home, 'supervisor', 'supervisor.lock'), 'utf8')
    .catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
  if (text === undefined) return false
  const pid = Number(text.trim())
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * 拉起一个入口脚本，原样转发它的输出，并在它打印就绪行时 resolve。
 *
 * 子进程沿用当前进程的 node 与 TS 装载参数（`process.execArgv`），所以不需要
 * 再经一层 npm/tsx 包装；它的 stdout 与 stderr 都进本进程的终端。
 * @param name - 子进程名。
 * @param entry - 入口脚本绝对路径。
 * @param args - 传给入口的参数。
 * @param readyLine - 就绪行正则，第一个捕获组是地址。
 * @returns 子进程与就绪 promise。
 */
function spawnEntry(name: string, entry: string, args: readonly string[], readyLine: RegExp): StartedEntry {
  const child = spawn(process.execPath, [...process.execArgv, entry, ...args], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const ready = new Promise<string>((resolveReady, rejectReady) => {
    let buffer = ''
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => {
      process.stdout.write(chunk)
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const match = readyLine.exec(line)
        if (match !== null) resolveReady(match[1] ?? '')
      }
    })
    child.stderr!.setEncoding('utf8')
    child.stderr!.on('data', (chunk: string) => process.stderr.write(chunk))
    child.once('error', rejectReady)
    child.once('exit', (code, signal) => {
      rejectReady(new Error(`${name} exited before it was ready (code=${code === null ? 'null' : code}, signal=${signal === null ? 'null' : signal})`))
    })
  })
  return { name, child, ready }
}

/**
 * 等一个子进程退出；已经退出时立即返回。
 * @param entry - 已拉起的入口。
 * @returns 退出信息。
 */
function whenExits(entry: StartedEntry): Promise<ChildExit> {
  const { child } = entry
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ name: entry.name, code: child.exitCode, signal: child.signalCode })
  }
  return new Promise<ChildExit>((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ name: entry.name, code, signal }))
  })
}

/**
 * 等一个子进程在给定时间内自己退出。
 * @param entry - 已拉起的入口。
 * @param ms - 最长等待时间。
 * @returns 等到了退出时为 true。
 */
function exitWithin(entry: StartedEntry, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolveWithin) => {
    const timer = setTimeout(() => {
      entry.child.off('exit', onExit)
      resolveWithin(false)
    }, ms)
    timer.unref()
    const onExit = (): void => {
      clearTimeout(timer)
      resolveWithin(true)
    }
    if (entry.child.exitCode !== null || entry.child.signalCode !== null) {
      clearTimeout(timer)
      resolveWithin(true)
      return
    }
    entry.child.once('exit', onExit)
  })
}

/**
 * 停掉一个入口及其进程树，并等它真正退出。
 *
 * 先给入口自己收尾的机会（控制台 Ctrl+C 会把 SIGINT 送到同一控制台的子进程，
 * 非 Windows 上这里再显式补一个 SIGTERM）；超时后按进程树强制结束——Windows
 * 上没有可投递的 SIGTERM，`child.kill()` 也只结束直接子进程，而 hostd 是
 * supervisor 的孙进程，所以用 `taskkill /T /F`。
 * @param entry - 已拉起的入口。
 * @returns 整棵树是否收干净。
 */
async function stopEntry(entry: StartedEntry): Promise<boolean> {
  const { child } = entry
  if (child.exitCode !== null || child.signalCode !== null) return true
  if (process.platform !== 'win32') child.kill('SIGTERM')
  if (await exitWithin(entry, STOP_GRACE_MS)) return true
  if (process.platform === 'win32' && child.pid !== undefined) {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    const killed = await new Promise<boolean>((resolveKilled) => {
      killer.once('exit', (code) => resolveKilled(code === 0))
      killer.once('error', () => resolveKilled(false))
    })
    if (!killed && child.exitCode === null && child.signalCode === null) child.kill()
    await whenExits(entry)
    return killed
  }
  child.kill('SIGKILL')
  await whenExits(entry)
  return true
}

/**
 * 停掉全部已拉起的入口。
 * @param entries - 已拉起的入口。
 * @returns 每个入口的进程树都收干净时为 true。
 */
async function stopStarted(entries: readonly StartedEntry[]): Promise<boolean> {
  const results = await Promise.all(entries.map(stopEntry))
  return results.every((clean) => clean)
}

/**
 * 等下一个停止信号，或任一子进程先退出。
 * @param entries - 已拉起的入口。
 * @returns 停止信号，或先退出的那个子进程。
 */
function waitForStop(entries: readonly StartedEntry[]): Promise<'signal' | ChildExit> {
  return new Promise<'signal' | ChildExit>((resolveStop) => {
    const finish = (reason: 'signal' | ChildExit): void => {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      resolveStop(reason)
    }
    const onSignal = (): void => finish('signal')
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    for (const entry of entries) {
      if (entry.child.exitCode !== null || entry.child.signalCode !== null) {
        finish({ name: entry.name, code: entry.child.exitCode, signal: entry.child.signalCode })
        return
      }
      entry.child.once('exit', (code, signal) => finish({ name: entry.name, code, signal }))
    }
  })
}

/**
 * 用系统默认浏览器打开地址。
 * @param url - 要打开的地址。
 */
function openBrowser(url: string): void {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true, windowsHide: true }).unref()
    return
  }
  spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref()
}

/**
 * 起整套产品并保持到 Ctrl+C / SIGTERM。
 * @param options - home、端口、浏览器与模型选项。
 */
export async function runUp(options: UpOptions): Promise<void> {
  const home = resolve(options.home)
  if (options.port !== 0 && await portListening(options.port)) {
    const url = `http://127.0.0.1:${options.port}`
    process.stdout.write(`new-harness up  ${url}\n`)
    if (options.browser) openBrowser(url)
    return
  }
  const started: StartedEntry[] = []
  // 启动窗口里按 Ctrl+C / SIGTERM：子进程可能还没就绪，先记下来，启动结束（或失败）
  // 后按同一条停进程树的路收尾，不把刚拉起的子进程留在后台。
  let interrupted = false
  const markInterrupted = (): void => {
    interrupted = true
  }
  process.on('SIGINT', markInterrupted)
  process.on('SIGTERM', markInterrupted)
  let url: string
  try {
    if (!(await supervisorRunning(home))) {
      process.stdout.write(`new-harness up  starting supervisor for ${home}\n`)
      const supervisor = spawnEntry('supervisor', SUPERVISOR_ENTRY, [
        'up',
        '--home', home,
        ...(options.controlPort === undefined ? [] : ['--control-port', String(options.controlPort)]),
        ...(options.hostdPort === undefined ? [] : ['--port', String(options.hostdPort)]),
      ], SUPERVISOR_READY)
      started.push(supervisor)
      await supervisor.ready
    }
    const web = spawnEntry('web', WEB_ENTRY, [
      '--port', String(options.port),
      '--home', home,
      ...(options.model === undefined ? [] : ['--model', options.model]),
    ], WEB_READY)
    started.push(web)
    url = await web.ready
  } catch (error) {
    await stopStarted(started)
    if (interrupted) return
    throw error
  } finally {
    process.off('SIGINT', markInterrupted)
    process.off('SIGTERM', markInterrupted)
  }
  if (interrupted) {
    await stopStarted(started)
    return
  }
  process.stdout.write(`new-harness up  ${url}\n`)
  if (options.browser) openBrowser(url)
  const reason = await waitForStop(started)
  const clean = await stopStarted(started)
  if (reason !== 'signal') {
    const signal = reason.signal === null ? '' : `, signal=${reason.signal}`
    process.stderr.write(`new-harness up: ${reason.name} exited (code=${reason.code === null ? 'null' : reason.code}${signal})\n`)
    process.exitCode = 1
  }
  if (!clean) {
    process.stderr.write('new-harness up: could not stop every child process tree\n')
    process.exitCode = 1
  }
}
