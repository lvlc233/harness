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

import { bootstrapSupervisor, startSupervisor } from './supervisor.ts'
import { DEFAULT_CONTROL_PORT } from './supervisor.ts'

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
 * 主入口。
 * @returns 完成时 resolve。
 */
async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2)
  if (command === undefined || command === '--help' || command === '-h') {
    process.stdout.write(`new-harness-supervisor <command> [options]

  serve      --home <dir> --release-root <dir> [--repo <live-repo>] [--port 4175] [--candidate-port 4176]
             [--preview-port 4177] [--candidate-root <dir>] [--control-port 4178] [--boot-timeout 30000] [--freeze-timeout 5000]
  bootstrap  --home <dir> --from <artifact-dir> [--release-root <dir>]
  candidate  --from <artifact-dir> | --from-worktree <id> [--timeout 5000] [--control-port 4178]
  candidate-shell --from <artifact-dir> | --from-worktree <id> [--control-port 4178]
  build --from-worktree <id> [--kind shell|world] [--control-port 4178]
  keep|cancel [--control-port 4178]
  rollback   --confirm [--control-port 4178]
  status|current|previous|candidate|stop  [--control-port 4178]
  worktree create [--id <id>] [--control-port 4178]
  worktree list | remove --id <id>       [--control-port 4178]
`)
    return
  }
  const controlPort = numberOf(args, '--control-port') ?? DEFAULT_CONTROL_PORT
  if (command === 'status' || command === 'current' || command === 'previous' || command === 'candidate') {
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
      ...(numberOf(args, '--timeout') === undefined ? {} : { timeoutMs: numberOf(args, '--timeout') }),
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
    if (!args.includes('--confirm')) throw new Error('rollback loses data written after keep; pass --confirm to proceed')
    print(await control(controlPort, '/rollback', 'POST', { confirm: true }))
    return
  }
  if (command === 'stop') {
    print(await control(controlPort, '/shutdown', 'POST', {}))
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
    const port = numberOf(args, '--port')
    const candidatePort = numberOf(args, '--candidate-port')
    const previewPort = numberOf(args, '--preview-port')
    const controlPortOption = numberOf(args, '--control-port')
    const bootTimeout = numberOf(args, '--boot-timeout')
    const freezeTimeout = numberOf(args, '--freeze-timeout')
    const candidateRoot = valueOf(args, '--candidate-root')
    const repo = valueOf(args, '--repo')
    const supervisor = await startSupervisor({
      home,
      releaseRoot,
      controlPort: controlPortOption ?? controlPort,
      ...(port === undefined ? {} : { hostdPort: port }),
      ...(candidatePort === undefined ? {} : { candidatePort }),
      ...(previewPort === undefined ? {} : { previewPort }),
      ...(candidateRoot === undefined ? {} : { candidateRoot }),
      ...(repo === undefined ? {} : { repo }),
      ...(bootTimeout === undefined ? {} : { bootTimeoutMs: bootTimeout }),
      ...(freezeTimeout === undefined ? {} : { freezeTimeoutMs: freezeTimeout }),
    })
    process.stdout.write(`new-harness supervisor  control ${supervisor.controlUrl}  hostd ${supervisor.hostdUrl}  candidate ${supervisor.candidateUrl}\n`)
    const stop = async (): Promise<void> => {
      await supervisor.shutdown()
      process.exit(0)
    }
    process.on('SIGINT', () => { void stop() })
    process.on('SIGTERM', () => { void stop() })
    return
  }
  throw new Error(`unknown command "${command}"`)
}

try {
  await main()
} catch (error) {
  process.stderr.write(`new-harness-supervisor: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
