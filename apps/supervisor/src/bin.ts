#!/usr/bin/env node
/**
 * `new-harness-supervisor`：独立 world 监护进程与控制面 CLI。
 *
 * serve 常驻：拿单实例锁、boot current（失败回 previous）、在控制端口上提供
 * status/current/previous/candidate/keep/cancel/rollback/shutdown。其他子命令走
 * 控制面，不直接改指针。
 *
 * @module @new-harness/supervisor/bin
 */

import { join, resolve } from 'node:path'
import { ensureHomeIdentity, resolveHarnessHome } from '@new-harness/home-paths'
import { bootstrapSupervisor, startSupervisor, SupervisorError } from './supervisor.ts'
import { DEFAULT_CONTROL_PORT } from './supervisor.ts'
import type { Supervisor } from './supervisor.ts'

/**
 * 解析 `--name value` 形式的选项。
 * @param args - 参数。
 * @param name - 选项名。
 * @returns 值。
 */
function valueOf(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index < 0 ? undefined : args[index + 1]
}

/**
 * 解析必填数字选项。
 * @param args - 参数。
 * @param name - 选项名。
 * @returns 数字；未提供时 undefined。
 */
function numberOf(args: readonly string[], name: string): number | undefined {
  const text = valueOf(args, name)
  if (text === undefined) return undefined
  const value = Number(text)
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer, got ${text}`)
  return value
}

/**
 * 把 JSON 打到 stdout。
 * @param value - 结果。
 */
function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

/**
 * 调控制面。
 * @param controlPort - 控制端口。
 * @param path - 路径。
 * @param method - 方法。
 * @param body - JSON 体。
 * @returns 解析后的 JSON。
 */
async function control(
  controlPort: number,
  path: string,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${controlPort}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = text === '' ? undefined : JSON.parse(text)
  } catch {
    parsed = text
  }
  if (!response.ok) {
    throw new Error(`control ${path} failed with HTTP ${response.status}: ${typeof parsed === 'object' && parsed !== null && 'error' in parsed ? JSON.stringify((parsed as { error: unknown }).error) : String(parsed)}`)
  }
  return parsed
}

/**
 * 按 CLI 参数启动 supervisor；serve 与 up 共用这一套端口/根目录参数。
 * @param args - 参数。
 * @param home - 已解析的 home 绝对路径。
 * @param releaseRoot - 已解析的 release 根。
 * @param repo - live 仓库；省略时 startSupervisor 用进程 cwd。
 * @returns 运行中的 supervisor。
 */
async function startFromArgs(
  args: readonly string[],
  home: string,
  releaseRoot: string,
  repo?: string,
): Promise<Supervisor> {
  const port = numberOf(args, '--port')
  const candidatePort = numberOf(args, '--candidate-port')
  const previewPort = numberOf(args, '--preview-port')
  const controlPortOption = numberOf(args, '--control-port')
  const bootTimeout = numberOf(args, '--boot-timeout')
  const candidateRoot = valueOf(args, '--candidate-root')
  return await startSupervisor({
    home,
    releaseRoot,
    ...(controlPortOption === undefined ? {} : { controlPort: controlPortOption }),
    ...(port === undefined ? {} : { hostdPort: port }),
    ...(candidatePort === undefined ? {} : { candidatePort }),
    ...(previewPort === undefined ? {} : { previewPort }),
    ...(candidateRoot === undefined ? {} : { candidateRoot }),
    ...(repo === undefined ? {} : { repo }),
    ...(bootTimeout === undefined ? {} : { bootTimeoutMs: bootTimeout }),
  })
}

/**
 * 打印 control/hostd 地址并保持常驻，SIGINT/SIGTERM 关掉 supervisor 后退出。
 * @param supervisor - 运行中的 supervisor。
 */
function keepRunning(supervisor: Supervisor): void {
  process.stdout.write(`new-harness supervisor  control ${supervisor.controlUrl}  hostd ${supervisor.hostdUrl}  candidate ${supervisor.candidateUrl}\n`)
  const stop = async (): Promise<void> => {
    await supervisor.shutdown()
    process.exit(0)
  }
  process.on('SIGINT', () => { void stop() })
  process.on('SIGTERM', () => { void stop() })
}

/**
 * 主入口。
 * @returns 完成时 resolve。
 */
async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2)
  if (command === undefined || command === '--help' || command === '-h') {
    process.stdout.write(`new-harness-supervisor <command> [options]

  up         [--home <dir>] [--release-root <dir>] [--repo <dir>] [--port 4175] [--candidate-port 4176]
             [--preview-port 4177] [--candidate-root <dir>] [--control-port 4178] [--boot-timeout 30000]
  serve      --home <dir> --release-root <dir> [--repo <live-repo>] [--port 4175] [--candidate-port 4176]
             [--preview-port 4177] [--candidate-root <dir>] [--control-port 4178] [--boot-timeout 30000]
  bootstrap  --home <dir> --from <artifact-dir> [--release-root <dir>]
  candidate  --from <artifact-dir> | --from-worktree <id> [--control-port 4178]
  candidate-shell --from <artifact-dir> | --from-worktree <id> [--control-port 4178]
  build --from-worktree <id> [--kind shell|world] [--control-port 4178]
  keep|cancel [--control-port 4178]
  rollback   [--control-port 4178]
  status|current|previous|candidate|stop  [--control-port 4178]
  worktree create [--id <id>] [--control-port 4178]
  worktree list | remove --id <id>       [--control-port 4178]
`)
    return
  }
  const controlPort = numberOf(args, '--control-port') ?? DEFAULT_CONTROL_PORT
  if (command === 'status' || command === 'current' || command === 'previous'
    // `candidate` 不带 --from/--from-worktree 时读候选；带参数时才创建候选。
    || (command === 'candidate' && valueOf(args, '--from') === undefined && valueOf(args, '--from-worktree') === undefined)) {
    print(await control(controlPort, `/${command}`))
    return
  }
  if (command === 'worktree') {
    const sub = args[0]
    if (sub === 'create') {
      const id = valueOf(args.slice(1), '--id')
      print(await control(controlPort, '/worktree', 'POST', id === undefined ? {} : { id }))
      return
    }
    if (sub === 'list') {
      print(await control(controlPort, '/worktree'))
      return
    }
    if (sub === 'remove') {
      const id = valueOf(args.slice(1), '--id')
      if (id === undefined) throw new Error('worktree remove needs --id <id>')
      print(await control(controlPort, '/worktree/remove', 'POST', { id }))
      return
    }
    throw new Error('worktree needs create|list|remove')
  }
  if (command === 'build') {
    const fromWorktree = valueOf(args, '--from-worktree')
    if (fromWorktree === undefined) throw new Error('build needs --from-worktree <id>')
    const kind = valueOf(args, '--kind')
    if (kind !== undefined && kind !== 'shell' && kind !== 'world') throw new Error('--kind must be shell or world')
    print(await control(controlPort, '/build', 'POST', { fromWorktree, ...(kind === undefined ? {} : { kind }) }))
    return
  }
  if (command === 'candidate') {
    const fromWorktree = valueOf(args, '--from-worktree')
    const from = valueOf(args, '--from')
    if (fromWorktree === undefined && from === undefined) {
      throw new Error('candidate needs --from <artifact-dir> or --from-worktree <id>')
    }
    print(await control(controlPort, '/candidate', 'POST', {
      ...(fromWorktree === undefined ? {} : { fromWorktree }),
      ...(from === undefined ? {} : { from }),
    }))
    return
  }
  if (command === 'candidate-shell') {
    const fromWorktree = valueOf(args, '--from-worktree')
    const from = valueOf(args, '--from')
    if (fromWorktree === undefined && from === undefined) {
      throw new Error('candidate-shell needs --from <artifact-dir> or --from-worktree <id>')
    }
    print(await control(controlPort, '/candidate-shell', 'POST', {
      ...(fromWorktree === undefined ? {} : { fromWorktree }),
      ...(from === undefined ? {} : { from }),
    }))
    return
  }
  if (command === 'keep') {
    print(await control(controlPort, '/candidate/keep', 'POST', {}))
    return
  }
  if (command === 'cancel') {
    print(await control(controlPort, '/candidate/cancel', 'POST', {}))
    return
  }
  if (command === 'rollback') {
    print(await control(controlPort, '/rollback', 'POST', {}))
    return
  }
  if (command === 'stop') {
    print(await control(controlPort, '/shutdown', 'POST', {}))
    return
  }
  if (command === 'up') {
    // 显式启动：home 缺省从 HARNESS_HOME/cwd 推出，release 根缺省 <home>/releases。
    // 身份先落盘（只建目录 + home.json），world 指针仍只由 bootstrap 写。
    const home = resolve(valueOf(args, '--home') ?? resolveHarnessHome(process.env, process.cwd()))
    const releaseRoot = resolve(valueOf(args, '--release-root') ?? join(home, 'releases'))
    const repo = resolve(valueOf(args, '--repo') ?? process.cwd())
    await ensureHomeIdentity(home)
    let supervisor: Supervisor
    try {
      supervisor = await startFromArgs(args, home, releaseRoot, repo)
    } catch (error) {
      // state 缺失/没有 current：保留原错误码，补上可执行的下一步。
      if (error instanceof SupervisorError && (error.code === 'state-missing' || error.code === 'no-current')) {
        throw new SupervisorError(
          error.code,
          `${error.message}; install the first release artifact with "bootstrap --home ${home} --from <artifact-dir> --release-root ${releaseRoot}" — "up" only boots the current release artifact and never builds the first artifact from source`,
        )
      }
      throw error
    }
    keepRunning(supervisor)
    return
  }
  const home = valueOf(args, '--home')
  if (home === undefined) throw new Error(`${command} needs --home <dir>`)
  if (command === 'bootstrap') {
    const from = valueOf(args, '--from')
    if (from === undefined) throw new Error('bootstrap needs --from <artifact-dir>')
    const releaseRoot = valueOf(args, '--release-root')
    print(await bootstrapSupervisor({ home, from, ...(releaseRoot === undefined ? {} : { releaseRoot }) }))
    return
  }
  if (command === 'serve') {
    const releaseRoot = valueOf(args, '--release-root')
    if (releaseRoot === undefined) throw new Error('serve needs --release-root <dir>')
    keepRunning(await startFromArgs(args, home, releaseRoot, valueOf(args, '--repo')))
    return
  }
  throw new Error(`unknown command "${command}"`)
}

try {
  await main()
} catch (error) {
  const code = error instanceof SupervisorError ? ` [${error.code}]` : ''
  process.stderr.write(`new-harness-supervisor${code}: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
