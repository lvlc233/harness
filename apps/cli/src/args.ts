/**
 * CLI 参数解析：`chat`、`sessions`、`search` 三个子命令。
 *
 * 未知选项直接报错，避免拼错后被静默忽略。
 *
 * @module @new-harness/cli/args
 */

/** 解析后的 chat 参数。 */
export interface ChatArgs {
  readonly command: 'chat'
  readonly resume: boolean
  readonly yes: boolean
  readonly allow: readonly string[]
  readonly deny: readonly string[]
  readonly sessionId?: string
  readonly provider?: string
  readonly model?: string
  readonly cwd?: string
  readonly home?: string
  readonly title?: string
  readonly preset?: string
  readonly readOnly: boolean
  readonly telemetry: boolean
  readonly retries?: number
  readonly sandbox?: "windows-low"
}

/** 解析后的 sessions 参数。 */
export interface SessionsArgs {
  readonly command: 'sessions'
  readonly home?: string
}

/** 解析后的 search 参数。 */
export interface SearchArgs {
  readonly command: 'search'
  readonly query: string
  readonly home?: string
  readonly regex: boolean
  readonly limit?: number
}

/** 解析后的 export 参数。 */
export interface ExportArgs {
  readonly command: 'export'
  readonly sessionId: string
  readonly home?: string
  readonly out?: string
}

/** 解析后的 run 参数。 */
export interface RunArgs {
  readonly command: 'run'
  readonly prompt: string
  readonly json: boolean
  readonly resume: boolean
  readonly yes: boolean
  readonly readOnly: boolean
  readonly telemetry: boolean
  readonly retries?: number
  readonly sandbox?: "windows-low"
  readonly sessionId?: string
  readonly provider?: string
  readonly model?: string
  readonly preset?: string
  readonly cwd?: string
  readonly home?: string
  readonly title?: string
}

/** 解析后的 fork 参数。 */
export interface ForkArgs {
  readonly command: 'fork'
  readonly sessionId: string
  readonly at?: number
  readonly home?: string
}

/** 解析后的 modes 参数。 */
export interface ModesArgs {
  readonly command: 'modes'
  readonly home?: string
}

/** 解析后的 turns 参数。 */
export interface TurnsArgs {
  readonly command: 'turns'
  readonly sessionId: string
  readonly home?: string
}

/** 解析后的 settings 参数。 */
export interface SettingsArgs {
  readonly command: 'settings'
  readonly action: 'show' | 'set' | 'unset'
  readonly key?: string
  readonly value?: string
  readonly home?: string
}

/** 解析失败或需要帮助时返回的结果。 */
export interface HelpResult {
  readonly help: true
  readonly text: string
}

const HELP = `new-harness <command> [options]

Commands:
  chat                start a chat session
  sessions            list saved sessions
  search <query>      search saved sessions
  export <id>         export a saved session as Markdown
  turns <id>          list turn summaries from a saved session
  fork <id>           fork a saved session at a turn boundary
  modes               list agent modes from <home>/presets
  settings [set|unset <key> [value]]  show or change persistent defaults
  run <prompt>        run one non-interactive turn

Chat options:
  --resume [id]       resume the latest session, or the given one
  --session <id>      open or create the given session
  --provider <name>   model provider (default: deepseek)
  --model <name>      model name (default: deepseek-chat)
  --cwd <dir>         working directory for tools
  --home <dir>        harness home (default: .harness)
  --title <text>      display title for this session
  --preset <name>     system prompt preset from <home>/presets/<name>.md
  --read-only         block tools that modify files or run commands
  --telemetry         append local telemetry to <home>/telemetry.jsonl
  --retries <n>       retry a provider before its first stream event
  --sandbox <mode>    sandbox implementation: windows-low
  --yes               set the ask fallback to allow
  --allow <regex>     allow shell commands matching the regex (repeatable)
  --deny <regex>      deny shell commands matching the regex (repeatable)

Sessions options:
  --home <dir>        harness home (default: .harness)

Search options:
  --home <dir>        harness home (default: .harness)
  --regex             treat the query as a regular expression
  --limit <n>         maximum hits (default: 50)

Export options:
  --home <dir>        harness home (default: .harness)
  --out <file>        write Markdown to a file instead of stdout

Turns options:
  --home <dir>        harness home (default: .harness)

Modes options:
  --home <dir>        harness home (default: .harness)

Fork options:
  --home <dir>        harness home (default: .harness)
  --at <seq>          copy events before this seq (default: after last turn/end)

Settings options:
  --home <dir>        harness home (default: .harness)

Run options:
  --home <dir>        harness home (default: .harness)
  --cwd <dir>         working directory for tools
  --provider <name>   model provider
  --model <name>      model name
  --preset <name>     system prompt preset
  --session <id>      open or create the given session
  --resume            resume the latest session
  --json              print JSON instead of plain text
  --read-only         block mutating tools
  --yes               allow shell commands without approval (default deny)

  -h, --help          show this help
`

/**
 * 解析命令行参数。
 * @param argv - 不含 node 与脚本名的参数。
 * @returns 子命令参数或帮助文本。
 */
export function parseArgs(argv: readonly string[]): ChatArgs | SessionsArgs | SearchArgs | ExportArgs | TurnsArgs | ForkArgs | ModesArgs | SettingsArgs | RunArgs | HelpResult {
  if (argv.includes('-h') || argv.includes('--help') || argv.length === 0) {
    return { help: true, text: HELP }
  }
  const [command, ...rest] = argv
  if (command === 'sessions') {
    let home: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag !== '--home') throw new Error(`unknown option "${flag}" for sessions`)
      const value = rest[index + 1]
      if (value === undefined) throw new Error('option "--home" needs a value')
      home = value
      index += 1
    }
    return { command: 'sessions', ...(home === undefined ? {} : { home }) }
  }
  if (command === 'search') {
    let home: string | undefined
    let regex = false
    let limit: number | undefined
    let query: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home') {
        const value = rest[index + 1]
        if (value === undefined) throw new Error('option "--home" needs a value')
        home = value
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
      ...(limit === undefined ? {} : { limit }),
    }
  }
  if (command === 'run') {
    let json = false
    let resume = false
    let yes = false
    let readOnly = false
    let telemetry = false
    let retries: number | undefined
  let sandbox: "windows-low" | undefined
    let sessionId: string | undefined
    let provider: string | undefined
    let model: string | undefined
    let preset: string | undefined
    let cwd: string | undefined
    let home: string | undefined
    let title: string | undefined
    let prompt: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      const next = (): string => {
        const value = rest[index + 1]
        if (value === undefined || value.startsWith('--')) throw new Error(`option "${flag}" needs a value`)
        index += 1
        return value
      }
      switch (flag) {
        case '--json': json = true; break
        case '--resume': resume = true; break
        case '--yes': yes = true; break
        case '--read-only': readOnly = true; break
        case '--telemetry': telemetry = true; break
        case '--retries': {
          const value = Number(next())
          if (!Number.isInteger(value) || value < 0) throw new Error('--retries must be a non-negative integer')
          retries = value
          break
        }
        case '--sandbox': {
          const value = next()
          if (value !== 'windows-low') throw new Error('--sandbox only supports windows-low')
          sandbox = value
          break
        }
        case '--session': sessionId = next(); break
        case '--provider': provider = next(); break
        case '--model': model = next(); break
        case '--preset': preset = next(); break
        case '--cwd': cwd = next(); break
        case '--home': home = next(); break
        case '--title': title = next(); break
        default:
          if (flag.startsWith('--')) throw new Error(`unknown option "${flag}" for run`)
          if (prompt !== undefined) throw new Error(`unexpected argument "${flag}"`)
          prompt = flag
      }
    }
    if (prompt === undefined) throw new Error('run needs a prompt')
    return {
      command: 'run',
      prompt,
      json,
      resume,
      yes,
      readOnly,
      telemetry,
      ...(retries === undefined ? {} : { retries }),
      ...(sandbox === undefined ? {} : { sandbox }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
      ...(preset === undefined ? {} : { preset }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(home === undefined ? {} : { home }),
      ...(title === undefined ? {} : { title }),
    }
  }
  if (command === 'settings') {
    let home: string | undefined
    let action: 'show' | 'set' | 'unset' = 'show'
    let key: string | undefined
    let value: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const argument = rest[index]!
      if (argument === '--home') {
        const next = rest[index + 1]
        if (next === undefined) throw new Error('option "--home" needs a value')
        home = next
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
    }
  }
  if (command === 'fork') {
    let home: string | undefined
    let at: number | undefined
    let sessionId: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--at') {
        const value = rest[index + 1]
        if (value === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = value
        else {
          at = Number(value)
          if (!Number.isInteger(at) || at < 0) throw new Error('--at must be a non-negative integer')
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
    return {
      command: 'fork',
      sessionId,
      ...(at === undefined ? {} : { at }),
      ...(home === undefined ? {} : { home }),
    }
  }
  if (command === 'modes') {
    let home: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home') {
        const next = rest[index + 1]
        if (next === undefined) throw new Error('option "--home" needs a value')
        home = next
        index += 1
      } else {
        throw new Error(`unknown option "${flag}" for modes`)
      }
    }
    return { command: 'modes', ...(home === undefined ? {} : { home }) }
  }
  if (command === 'turns') {
    let home: string | undefined
    let sessionId: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home') {
        const next = rest[index + 1]
        if (next === undefined) throw new Error('option "--home" needs a value')
        home = next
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
    }
  }
  if (command === 'export') {
    let home: string | undefined
    let out: string | undefined
    let sessionId: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      if (flag === '--home' || flag === '--out') {
        const value = rest[index + 1]
        if (value === undefined) throw new Error(`option "${flag}" needs a value`)
        if (flag === '--home') home = value
        else out = value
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
    }
  }
  if (command !== 'chat') {
    throw new Error(`unknown command "${command ?? ''}"; expected "chat", "sessions", "search", or "export"`)
  }
  let resume = false
  let yes = false
  const allow: string[] = []
  const deny: string[] = []
  let sessionId: string | undefined
  let provider: string | undefined
  let model: string | undefined
  let cwd: string | undefined
  let home: string | undefined
  let title: string | undefined
  let preset: string | undefined
  let readOnly = false
  let telemetry = false
  let retries: number | undefined
  let sandbox: "windows-low" | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!
    const next = (): string => {
      const value = rest[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`option "${flag}" needs a value`)
      index += 1
      return value
    }
    switch (flag) {
      case '--resume': {
        resume = true
        const value = rest[index + 1]
        if (value !== undefined && !value.startsWith('--')) {
          sessionId = value
          index += 1
        }
        break
      }
      case '--session':
        sessionId = next()
        break
      case '--provider':
        provider = next()
        break
      case '--model':
        model = next()
        break
      case '--cwd':
        cwd = next()
        break
      case '--home':
        home = next()
        break
      case '--title':
        title = next()
        break
      case '--preset':
        preset = next()
        break
      case '--read-only':
        readOnly = true
        break
      case '--telemetry':
        telemetry = true
        break
      case '--retries': {
        const value = Number(next())
        if (!Number.isInteger(value) || value < 0) throw new Error('--retries must be a non-negative integer')
        retries = value
        break
      }
      case '--sandbox': {
        const value = next()
        if (value !== 'windows-low') throw new Error('--sandbox only supports windows-low')
        sandbox = value
        break
      }
      case '--yes':
        yes = true
        break
      case '--allow':
        allow.push(next())
        break
      case '--deny':
        deny.push(next())
        break
      default:
        throw new Error(`unknown option "${flag}"`)
    }
  }
  return {
    command: 'chat',
    resume,
    yes,
    allow,
    deny,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(home === undefined ? {} : { home }),
    ...(title === undefined ? {} : { title }),
    ...(preset === undefined ? {} : { preset }),
    readOnly,
    telemetry,
    ...(retries === undefined ? {} : { retries }),
    ...(sandbox === undefined ? {} : { sandbox }),
  }
}
