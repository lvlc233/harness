/**
 * `chat` 命令的参数解析。
 *
 * 只支持 `chat` 与 `sessions` 两个子命令与少量长选项；未知选项直接报错，
 * 避免拼错后被静默忽略。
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
}

/** 解析后的 sessions 参数。 */
export interface SessionsArgs {
  readonly command: 'sessions'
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

Chat options:
  --resume [id]       resume the latest session, or the given one
  --session <id>      open or create the given session
  --provider <name>   model provider (default: deepseek)
  --model <name>      model name (default: deepseek-chat)
  --cwd <dir>         working directory for tools
  --home <dir>        harness home (default: .harness)
  --title <text>      display title for this session
  --yes               approve every shell command without asking
  --allow <regex>     allow shell commands matching the regex (repeatable)
  --deny <regex>      deny shell commands matching the regex (repeatable)

Sessions options:
  --home <dir>        harness home (default: .harness)

  -h, --help          show this help
`

/**
 * 解析命令行参数。
 * @param argv - 不含 node 与脚本名的参数。
 * @returns chat/sessions 参数或帮助文本。
 */
export function parseArgs(argv: readonly string[]): ChatArgs | SessionsArgs | HelpResult {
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
  if (command !== 'chat') {
    throw new Error(`unknown command "${command ?? ''}"; expected "chat" or "sessions"`)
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
  }
}
