/**
 * 非 chat/run 子命令的参数解析。
 *
 * @module @new-harness/cli/args/commands
 */

import type { AttachmentsArgs, BrowserArgs, EvalArgs, ExportArgs, ForkArgs, JobsArgs, ModesArgs, PluginsArgs, ProfileArgs, ProvidersArgs, ReplayArgs, RpcArgs, SearchArgs, SessionsArgs, SettingsArgs, TasksArgs, TraceArgs, TurnsArgs, UsageArgs } from '../args.ts'

/**
 * 解析 browser 参数：`browser open <url>` 或 `browser shot <url> [--out <file>]`。
 * @param rest - 子命令之后的参数。
 * @returns browser 参数。
 */
export function parseBrowser(rest: readonly string[]): BrowserArgs {
  let action: 'open' | 'shot' | undefined
  let url: string | undefined
  let json = false
  let out: string | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index]!
    if (argument === '--json') {
      json = true
    } else if (argument === '--out') {
      const value = rest[index + 1]
      if (value === undefined) throw new Error('option "--out" needs a value')
      out = value
      index += 1
    } else if (argument.startsWith('--')) {
      throw new Error(`unknown option "${argument}" for browser`)
    } else if (action === undefined) {
      if (argument !== 'open' && argument !== 'shot') {
        throw new Error(`unknown browser action "${argument}"; expected "open" or "shot"`)
      }
      action = argument
    } else if (url === undefined) {
      url = argument
    } else {
      throw new Error(`unexpected argument "${argument}"`)
    }
  }
  if (action === undefined) throw new Error('browser needs an action: open or shot')
  if (url === undefined) throw new Error(`browser ${action} needs a URL`)
  if (action === 'open' && out !== undefined) throw new Error('option "--out" only applies to browser shot')
  return {
    command: 'browser',
    action,
    url,
    json,
    ...(out === undefined ? {} : { out }),
  }
}

/**
 * 解析 rpc 参数；只暴露 stdio server 需要的目录、会话与审批开关。
 * @param rest - 子命令之后的参数。
 * @returns rpc 参数。
 */
export function parseRpc(rest: readonly string[]): RpcArgs {
  let yes = false
  let resume = false
  let sessionId: string | undefined
  let profile: string | undefined
  let cwd: string | undefined
  let home: string | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!
    if (flag === '--yes') {
      yes = true
    } else if (flag === '--resume') {
      resume = true
    } else if (flag === '--session' || flag === '--profile' || flag === '--cwd' || flag === '--home') {
      const value = rest[index + 1]
      if (value === undefined) throw new Error(`option "${flag}" needs a value`)
      if (flag === '--session') sessionId = value
      else if (flag === '--profile') profile = value
      else if (flag === '--cwd') cwd = value
      else home = value
      index += 1
    } else {
      throw new Error(`unknown option "${flag}" for rpc`)
    }
  }
  return {
    command: 'rpc',
    yes,
    resume,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(profile === undefined ? {} : { profile }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(home === undefined ? {} : { home }),
  }
}

export function parseEval(rest: readonly string[]): EvalArgs {
    let action: 'run' | undefined
    let dir: string | undefined
    let json = false
    for (let index = 0; index < rest.length; index += 1) {
      const argument = rest[index]!
      if (argument === '--json') {
        json = true
      } else if (argument.startsWith('--')) {
        throw new Error(`unknown option "${argument}" for eval`)
      } else if (action === undefined) {
        if (argument !== 'run') throw new Error(`unknown eval action "${argument}"; expected "run"`)
        action = argument
      } else if (dir === undefined) {
        dir = argument
      } else {
        throw new Error(`unexpected argument "${argument}"`)
      }
    }
    if (action === undefined) throw new Error('eval needs an action: run')
    if (dir === undefined) throw new Error('eval run needs a fixture directory')
    return {
      command: 'eval',
      action,
      dir,
      json,
    }
}

/**
 * 解析 modes 参数：`modes [list]`、`modes show <id>`、
 * `modes validate <id> [--file <path>|-]`、`modes use <id>`。
 * @param rest - 子命令之后的参数。
 * @returns modes 参数。
 */
export function parseModes(rest: readonly string[]): ModesArgs {
  const actions = ['list', 'show', 'validate', 'use'] as const
  let action: ModesArgs['action'] = 'list'
  let id: string | undefined
  let file: string | undefined
  let json = false
  let home: string | undefined
  let profile: string | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!
    if (flag === '--json') {
      json = true
    } else if (flag === '--home' || flag === '--profile' || flag === '--file') {
      const value = rest[index + 1]
      if (value === undefined) throw new Error(`option "${flag}" needs a value`)
      if (flag === '--home') home = value
      else if (flag === '--profile') profile = value
      else file = value
      index += 1
    } else if (flag.startsWith('--')) {
      throw new Error(`unknown option "${flag}" for modes`)
    } else if (actions.includes(flag as ModesArgs['action']) && id === undefined) {
      action = flag as ModesArgs['action']
    } else if (id === undefined) {
      id = flag
    } else {
      throw new Error(`unexpected argument "${flag}" for modes`)
    }
  }
  if (action !== 'list' && id === undefined) throw new Error(`modes ${action} needs a mode id`)
  if (file !== undefined && action !== 'validate') {
    throw new Error('option "--file" only applies to modes validate')
  }
  return {
    command: 'modes',
    action,
    ...(id === undefined ? {} : { id }),
    ...(file === undefined ? {} : { file }),
    json,
    ...(home === undefined ? {} : { home }),
    ...(profile === undefined ? {} : { profile }),
  }
}

export function parseAttachments(rest: readonly string[]): AttachmentsArgs {
    let home: string | undefined
    let profile: string | undefined
    let action: 'gc' | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--profile') {
        const value = rest[index + 1]
        if (value === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = value
        else profile = value
        index += 1
      } else if (flag.startsWith('--')) {
        throw new Error(`unknown option "${flag}" for attachments`)
      } else if (action === undefined) {
        if (flag !== 'gc') throw new Error(`unknown attachments action "${flag}"; expected "gc"`)
        action = flag
      } else {
        throw new Error(`unexpected argument "${flag}"`)
      }
    }
    if (action === undefined) throw new Error('attachments needs an action: gc')
    return {
      command: 'attachments',
      action,
      ...(home === undefined ? {} : { home }),
      ...(profile === undefined ? {} : { profile }),
    }
}

export function parseSessions(rest: readonly string[]): SessionsArgs {
    let home: string | undefined
    let profile: string | undefined
    let action: SessionsArgs['action'] = 'list'
    let query: string | undefined
    let json = false
    let limit: number | undefined
    let regex = false
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--profile' || flag === '--limit') {
        const value = rest[index + 1]
        if (value === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = value
        else if (flag === '--profile') profile = value
        else {
          limit = Number(value)
          if (!Number.isInteger(limit) || limit <= 0) throw new Error('--limit must be a positive integer')
        }
        index += 1
      } else if (flag === '--json') {
        json = true
      } else if (flag === '--regex') {
        regex = true
      } else if (!flag.startsWith('--') && flag === 'search') {
        action = 'search'
      } else if (action === 'search' && query === undefined && !flag.startsWith('--')) {
        query = flag
      } else if (flag.startsWith('--')) {
        throw new Error(`unknown option "${flag}" for sessions`)
      } else {
        throw new Error(`unexpected argument "${flag}" for sessions; expected "search <query>"`)
      }
    }
    if (action === 'search' && (query === undefined || query.trim() === '')) {
      throw new Error('sessions search needs a query')
    }
    return {
      command: 'sessions',
      action,
      ...(query === undefined ? {} : { query }),
      json,
      ...(limit === undefined ? {} : { limit }),
      regex,
      ...(home === undefined ? {} : { home }),
      ...(profile === undefined ? {} : { profile }),
    }
}

export function parseSearch(rest: readonly string[]): SearchArgs {
    let home: string | undefined
    let profile: string | undefined
    let regex = false
    let limit: number | undefined
    let query: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--profile') {
        const value = rest[index + 1]
        if (value === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = value
        else profile = value
        index += 1
      } else if (flag === '--regex') {
        regex = true
      } else if (flag === '--limit') {
        const value = rest[index + 1]
        if (value === undefined || !/^[1-9]\d*$/.test(value)) throw new Error('option "--limit" needs a positive integer')
        limit = Number(value)
        index += 1
      } else if (flag.startsWith('--')) {
        throw new Error(`unknown option "${flag}" for search`)
      } else if (query === undefined) {
        query = flag
      } else {
        throw new Error(`unexpected argument "${flag}"`)
      }
    }
    if (query === undefined || query.length === 0) throw new Error('search needs a query')
    return {
      command: 'search',
      query,
      regex,
      ...(home === undefined ? {} : { home }),
      ...(profile === undefined ? {} : { profile }),
      ...(limit === undefined ? {} : { limit }),
    }
}

export function parseSettings(rest: readonly string[]): SettingsArgs {
    let home: string | undefined
    let profile: string | undefined
    let action: 'show' | 'set' | 'unset' = 'show'
    let key: string | undefined
    let value: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const argument = rest[index]!
      if (argument === '--home' || argument === '--profile') {
        const next = rest[index + 1]
        if (next === undefined) throw new Error(`option "${argument}" needs a value`)
        if (argument === '--home') home = next
        else profile = next
        index += 1
      } else if (argument === 'set' && action === 'show') {
        action = 'set'
      } else if (argument === 'unset' && action === 'show') {
        action = 'unset'
      } else if (argument.startsWith('--')) {
        throw new Error(`unknown option "${argument}" for settings`)
      } else if (action === 'set') {
        if (key === undefined) key = argument
        else if (value === undefined) value = argument
        else throw new Error(`unexpected argument "${argument}"`)
      } else if (action === 'unset') {
        if (key === undefined) key = argument
        else throw new Error(`unexpected argument "${argument}"`)
      } else {
        throw new Error(`unexpected argument "${argument}"`)
      }
    }
    if (action === 'set' && (key === undefined || value === undefined)) {
      throw new Error('settings set needs a key and a value')
    }
    if (action === 'unset' && key === undefined) throw new Error('settings unset needs a key')
    return {
      command: 'settings',
      action,
      ...(key === undefined ? {} : { key }),
      ...(value === undefined ? {} : { value }),
      ...(home === undefined ? {} : { home }),
      ...(profile === undefined ? {} : { profile }),
    }
}

export function parseFork(rest: readonly string[]): ForkArgs {
    let home: string | undefined
    let profile: string | undefined
    let at: number | undefined
    let seq: number | undefined
    let sessionId: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--at' || flag === '--seq' || flag === '--profile') {
        const value = rest[index + 1]
        if (value === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = value
        else if (flag === '--profile') profile = value
        else if (flag === '--at') {
          at = Number(value)
          if (!Number.isInteger(at) || at < 0) throw new Error('--at must be a non-negative integer')
        } else {
          seq = Number(value)
          if (!Number.isInteger(seq) || seq < 0) throw new Error('--seq must be a non-negative integer')
        }
        index += 1
      } else if (flag.startsWith('--')) {
        throw new Error(`unknown option "${flag}" for fork`)
      } else if (sessionId === undefined) {
        sessionId = flag
      } else {
        throw new Error(`unexpected argument "${flag}"`)
      }
    }
    if (sessionId === undefined) throw new Error('fork needs a session id')
    if (at !== undefined && seq !== undefined) throw new Error('fork accepts either --at or --seq, not both')
    return {
      command: 'fork',
      sessionId,
      ...(at === undefined ? {} : { at }),
      ...(seq === undefined ? {} : { seq }),
      ...(home === undefined ? {} : { home }),
      ...(profile === undefined ? {} : { profile }),
    }
}

export function parseProviders(rest: readonly string[]): ProvidersArgs {
    let home: string | undefined
    let profile: string | undefined
    let json = false
    let discover = false
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--profile') {
        const next = rest[index + 1]
        if (next === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = next
        else profile = next
        index += 1
      } else if (flag === '--json') {
        json = true
      } else if (flag === '--discover') {
        discover = true
      } else {
        throw new Error(`unknown option "${flag}" for providers`)
      }
    }
    return {
      command: 'providers',
      json,
      discover,
      ...(home === undefined ? {} : { home }),
      ...(profile === undefined ? {} : { profile }),
    }
}

export function parseTurns(rest: readonly string[]): TurnsArgs {
    let home: string | undefined
    let profile: string | undefined
    let sessionId: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--profile') {
        const next = rest[index + 1]
        if (next === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = next
        else profile = next
        index += 1
      } else if (flag.startsWith('--')) {
        throw new Error(`unknown option "${flag}" for turns`)
      } else if (sessionId === undefined) {
        sessionId = flag
      } else {
        throw new Error(`unexpected argument "${flag}"`)
      }
    }
    if (sessionId === undefined) throw new Error('turns needs a session id')
    return {
      command: 'turns',
      sessionId,
      ...(home === undefined ? {} : { home }),
      ...(profile === undefined ? {} : { profile }),
    }
}

export function parseTrace(rest: readonly string[]): TraceArgs {
    let home: string | undefined
    let profile: string | undefined
    let json = false
    let sessionId: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--profile' || flag === '--session') {
        const next = rest[index + 1]
        if (next === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = next
        else if (flag === '--profile') profile = next
        else sessionId = next
        index += 1
      } else if (flag === '--json') {
        json = true
      } else if (flag.startsWith('--')) {
        throw new Error(`unknown option "${flag}" for trace`)
      } else if (sessionId === undefined) {
        sessionId = flag
      } else {
        throw new Error(`unexpected argument "${flag}"`)
      }
    }
    return {
      command: 'trace',
      ...(sessionId === undefined ? {} : { sessionId }),
      json,
      ...(home === undefined ? {} : { home }),
      ...(profile === undefined ? {} : { profile }),
    }
}

export function parseReplay(rest: readonly string[]): ReplayArgs {
    let home: string | undefined
    let profile: string | undefined
    let json = false
    let sessionId: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--profile' || flag === '--session') {
        const next = rest[index + 1]
        if (next === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = next
        else if (flag === '--profile') profile = next
        else sessionId = next
        index += 1
      } else if (flag === '--json') {
        json = true
      } else if (flag.startsWith('--')) {
        throw new Error(`unknown option "${flag}" for replay`)
      } else if (sessionId === undefined) {
        sessionId = flag
      } else {
        throw new Error(`unexpected argument "${flag}"`)
      }
    }
    return {
      command: 'replay',
      ...(sessionId === undefined ? {} : { sessionId }),
      json,
      ...(home === undefined ? {} : { home }),
      ...(profile === undefined ? {} : { profile }),
    }
}

export function parseUsage(rest: readonly string[]): UsageArgs {
    let home: string | undefined
    let profile: string | undefined
    let json = false
    let sessionId: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--profile' || flag === '--session') {
        const next = rest[index + 1]
        if (next === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = next
        else if (flag === '--profile') profile = next
        else sessionId = next
        index += 1
      } else if (flag === '--json') {
        json = true
      } else if (flag.startsWith('--')) {
        throw new Error(`unknown option "${flag}" for usage`)
      } else if (sessionId === undefined) {
        sessionId = flag
      } else {
        throw new Error(`unexpected argument "${flag}"`)
      }
    }
    return {
      command: 'usage',
      ...(sessionId === undefined ? {} : { sessionId }),
      json,
      ...(home === undefined ? {} : { home }),
      ...(profile === undefined ? {} : { profile }),
    }
}

export function parseExport(rest: readonly string[]): ExportArgs {
    let home: string | undefined
    let profile: string | undefined
    let out: string | undefined
    let sessionId: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--out' || flag === '--profile') {
        const value = rest[index + 1]
        if (value === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = value
        else if (flag === '--out') out = value
        else profile = value
        index += 1
      } else if (flag.startsWith('--')) {
        throw new Error(`unknown option "${flag}" for export`)
      } else if (sessionId === undefined) {
        sessionId = flag
      } else {
        throw new Error(`unexpected argument "${flag}"`)
      }
    }
    if (sessionId === undefined) throw new Error('export needs a session id')
    return {
      command: 'export',
      sessionId,
      ...(home === undefined ? {} : { home }),
      ...(out === undefined ? {} : { out }),
      ...(profile === undefined ? {} : { profile }),
    }
}

export function parseProfile(rest: readonly string[]): ProfileArgs {
    let action: 'install' | 'remove' | 'sync' | 'list' | undefined
    let spec: string | undefined
    let name: string | undefined
    let profile = 'default'
    let home: string | undefined
    let packageManager: 'npm' | 'pnpm' = 'npm'
    for (let index = 0; index < rest.length; index += 1) {
      const argument = rest[index]!
      if (argument === '--home' || argument === '--profile' || argument === '--pm') {
        const next = rest[index + 1]
        if (next === undefined) throw new Error(`option "${argument}" needs a value`)
        if (argument === '--home') home = next
        else if (argument === '--profile') profile = next
        else {
          if (next !== 'npm' && next !== 'pnpm') {
            throw new Error(`option "--pm" must be "npm" or "pnpm", got "${next}"`)
          }
          packageManager = next
        }
        index += 1
      } else if (argument === '--pnpm') {
        // `--pm pnpm` 的简写；sync 最常用，install/remove 也接受。
        packageManager = 'pnpm'
      } else if (argument.startsWith('--')) {
        throw new Error(`unknown option "${argument}" for profile`)
      } else if (action === undefined) {
        if (argument !== 'install' && argument !== 'remove' && argument !== 'sync' && argument !== 'list') {
          throw new Error(`unknown profile action "${argument}"; expected "install", "remove", "sync" or "list"`)
        }
        action = argument
      } else if (action === 'install' && spec === undefined) {
        spec = argument
      } else if (action === 'remove' && name === undefined) {
        name = argument
      } else {
        throw new Error(`unexpected argument "${argument}"`)
      }
    }
    if (action === undefined) throw new Error('profile needs an action: install, remove, sync, or list')
    if (action === 'install') {
      if (spec === undefined) throw new Error('profile install needs a package spec')
      return {
        command: 'profile',
        action,
        spec,
        profile,
        packageManager,
        ...(home === undefined ? {} : { home }),
      }
    }
    if (action === 'remove') {
      if (name === undefined) throw new Error('profile remove needs a bundle package name')
      return {
        command: 'profile',
        action,
        name,
        profile,
        packageManager,
        ...(home === undefined ? {} : { home }),
      }
    }
    if (action === 'sync') {
      return {
        command: 'profile',
        action,
        profile,
        packageManager,
        ...(home === undefined ? {} : { home }),
      }
    }
    return {
      command: 'profile',
      action,
      profile,
      ...(home === undefined ? {} : { home }),
    }
}

/**
 * 解析 jobs 参数：`jobs [list] [--session <id>] [--json]`、
 * `jobs output <id> [--offset <n>]`、`jobs kill <id>`。
 *
 * 历史任务只从会话记录里读；`output` / `kill` 的实时执行只存在于 chat REPL，
 * 独立进程里没有注册表——这两个动作在这里只解析参数，由调用方如实报告。
 * @param rest - 子命令之后的参数。
 * @returns jobs 参数。
 */
export function parseJobs(rest: readonly string[]): JobsArgs {
  let action: JobsArgs['action'] = 'list'
  let jobId: string | undefined
  let offset: number | undefined
  let json = false
  let sessionId: string | undefined
  let home: string | undefined
  let profile: string | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!
    if (flag === '--json') {
      json = true
    } else if (flag === '--home' || flag === '--profile' || flag === '--session') {
      const value = rest[index + 1]
      if (value === undefined) throw new Error(`option "${flag}" needs a value`)
      if (flag === '--home') home = value
      else if (flag === '--profile') profile = value
      else sessionId = value
      index += 1
    } else if (flag === '--offset') {
      const value = rest[index + 1]
      if (value === undefined) throw new Error('option "--offset" needs a value')
      if (!/^\d+$/.test(value)) throw new Error('option "--offset" must be a non-negative integer')
      offset = Number(value)
      index += 1
    } else if (flag.startsWith('--')) {
      throw new Error(`unknown option "${flag}" for jobs`)
    } else if (action === 'list' && (flag === 'output' || flag === 'kill')) {
      action = flag
    } else if (jobId === undefined) {
      jobId = flag
    } else {
      throw new Error(`unexpected argument "${flag}" for jobs`)
    }
  }
  if (action !== 'list' && jobId === undefined) throw new Error(`jobs ${action} needs a job id`)
  return {
    command: 'jobs',
    action,
    ...(jobId === undefined ? {} : { jobId }),
    ...(offset === undefined ? {} : { offset }),
    json,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(home === undefined ? {} : { home }),
    ...(profile === undefined ? {} : { profile }),
  }
}

/**
 * 解析 tasks 参数：`tasks [<id>] [--session <id>] [--json]`。
 * @param rest - 子命令之后的参数。
 * @returns tasks 参数。
 */
export function parseTasks(rest: readonly string[]): TasksArgs {
  let home: string | undefined
  let profile: string | undefined
  let sessionId: string | undefined
  let json = false
  let id: string | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!
    if (flag === '--home' || flag === '--profile' || flag === '--session') {
      const next = rest[index + 1]
      if (next === undefined) throw new Error(`option "${flag}" needs a value`)
      if (flag === '--home') home = next
      else if (flag === '--profile') profile = next
      else sessionId = next
      index += 1
    } else if (flag === '--json') {
      json = true
    } else if (flag.startsWith('--')) {
      throw new Error(`unknown option "${flag}" for tasks`)
    } else if (id === undefined) {
      id = flag
    } else {
      throw new Error(`unexpected argument "${flag}"`)
    }
  }
  return {
    command: 'tasks',
    ...(id === undefined ? {} : { id }),
    ...(sessionId === undefined ? {} : { sessionId }),
    json,
    ...(home === undefined ? {} : { home }),
    ...(profile === undefined ? {} : { profile }),
  }
}

/**
 * 解析 plugins 参数：`plugins [list|install|remove|enable|disable|reload] [target] [--json]`。
 * @param rest - 子命令之后的参数。
 * @returns plugins 参数。
 */
export function parsePlugins(rest: readonly string[]): PluginsArgs {
  const actions = ['list', 'install', 'remove', 'enable', 'disable', 'reload'] as const
  let action: PluginsArgs['action'] = 'list'
  let target: string | undefined
  let json = false
  let home: string | undefined
  let profile: string | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!
    if (flag === '--json') {
      json = true
    } else if (flag === '--home' || flag === '--profile') {
      const next = rest[index + 1]
      if (next === undefined) throw new Error(`option "${flag}" needs a value`)
      if (flag === '--home') home = next
      else profile = next
      index += 1
    } else if (flag.startsWith('--')) {
      throw new Error(`unknown option "${flag}" for plugins`)
    } else if (actions.includes(flag as PluginsArgs['action'])) {
      action = flag as PluginsArgs['action']
    } else if (target === undefined) {
      target = flag
    } else {
      throw new Error(`unexpected argument "${flag}" for plugins`)
    }
  }
  if (action !== 'list' && target === undefined) throw new Error(`plugins ${action} needs a target`)
  return {
    command: 'plugins',
    action,
    ...(target === undefined ? {} : { target }),
    json,
    ...(home === undefined ? {} : { home }),
    ...(profile === undefined ? {} : { profile }),
  }
}