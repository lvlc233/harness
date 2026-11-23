/**
 * `chat` 命令的参数解析。
 *
 * 只支持一个子命令与少量长选项；未知选项直接报错，避免拼错后被静默忽略。
 *
 * @module @new-harness/cli/args
 */

/** 解析后的 chat 参数。 */
export interface ChatArgs {
  readonly command: 'chat'
  readonly resume: boolean
  readonly sessionId?: string
  readonly provider?: string
  readonly model?: string
  readonly cwd?: string
  readonly home?: string
  readonly yes: boolean
}

/** 解析失败或需要帮助时返回的结果。 */
export interface HelpResult {
  readonly help: true
  readonly text: string
}

const HELP = `new-harness chat [options]

Options:
  --resume [id]       resume the latest session, or the given one
  --session <id>      open or create the given session
  --provider <name>   model provider (default: deepseek)
  --model <name>      model name (default: deepseek-chat)
  --cwd <dir>         working directory for file tools
  --home <dir>        harness home (default: .harness)
  --yes               approve every shell command without asking
  -h, --help          show this help
`

/**
 * 解析命令行参数。
 * @param argv - 不含 node 与脚本名的参数。
 * @returns chat 参数或帮助文本。
 */
export function parseArgs(argv: readonly string[]): ChatArgs | HelpResult {
  if (argv.includes('-h') || argv.includes('--help')) return { help: true, text: HELP }
  const [command, ...rest] = argv
  if (command !== 'chat') {
    throw new Error(`unknown command "${command ?? ''}"; expected "chat"`)
  }
  let resume = false
  let sessionId: string | undefined
  let provider: string | undefined
  let model: string | undefined
  let cwd: string | undefined
  let home: string | undefined
  let yes = false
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
      case '--yes':
        yes = true
        break
      default:
        throw new Error(`unknown option "${flag}"`)
    }
  }
  return {
    command: 'chat',
    resume,
    yes,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(home === undefined ? {} : { home }),
  }
}
