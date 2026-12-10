/**
 * CLI 参数解析：`chat`、`sessions`、`search` 等子命令。
 *
 * 未知选项直接报错，避免拼错后被静默忽略。
 *
 * @module @new-harness/cli/args
 */

import { parseChat } from './args/chat.ts'
import { parseAttachments, parseBrowser, parseEval, parseExport, parseFork, parseJobs, parseModes, parsePlugins, parseProfile, parseProviders, parseReplay, parseRpc, parseSearch, parseSessions, parseSettings, parseTasks, parseTrace, parseTurns, parseUsage } from './args/commands.ts'
import { parseRun } from './args/run.ts'
import { parseUp } from './args/up.ts'
import type { SessionBudget } from '@new-harness/base'

/**
 * 现有子命令；首参命中它们时按子命令解析，不会被当成 profile 名。
 *
 * 与 `parseArgs()` 的分支同源：这里的集合决定“首参优先当命令”。
 */
export const KNOWN_COMMANDS: ReadonlySet<string> = new Set([
  'chat',
  'sessions',
  'modes',
  'jobs',
  'plugins',
  'tasks',
  'search',
  'export',
  'turns',
  'trace',
  'replay',
  'fork',
  'settings',
  'providers',
  'profile',
  'run',
  'attachments',
  'usage',
  'eval',
  'rpc',
  'browser',
  'up',
])

/**
 * 首参既是子命令、又有同名 profile 时的提示。
 *
 * `new-harness chat` 永远进 chat 子命令；如果 `<home>/profiles/chat/profile.json` 也
 * 存在，用户很可能想进那个 profile。这里只提示，不改变优先级：命令解析已经
 * 固定，静默走子命令才是坑。
 *
 * @param first - 命令行首参。
 * @param profileExists - `<baseHome>/profiles/<first>/profile.json` 是否存在。
 * @returns 要写到 stderr 的提示；首参不是命令或没有同名 profile 时为 undefined。
 */
export function shadowedProfileWarning(first: string | undefined, profileExists: boolean): string | undefined {
  if (first === undefined || !KNOWN_COMMANDS.has(first) || !profileExists) return undefined
  return `profile "${first}" is shadowed by the "${first}" subcommand; use --profile ${first} to start that profile`
}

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
  /** Agent 模式 id；省略时用缺省模式（`modes use` 记下的，或内置 react）。 */
  readonly mode?: string
  readonly reasoningEffort?: string
  readonly maxTokens?: number
  readonly temperature?: number
  readonly cwd?: string
  readonly home?: string
  readonly title?: string
  readonly readOnlyTools: boolean
  readonly telemetry: boolean
  readonly sandbox?: "windows-low"
  /** 会话级 token 预算；由 `--max-*-tokens` 合成。 */
  readonly budget?: SessionBudget
  readonly profile?: string
  readonly dumpProfile: boolean
  readonly dumpConfig: boolean
  readonly dumpConfigSchema: boolean
}

/** 解析后的 modes 参数。 */
export interface ModesArgs {
  readonly command: 'modes'
  /** `list` 列出全部模式；`show` 读原文；`validate` 校验；`use` 记缺省模式。 */
  readonly action: 'list' | 'show' | 'validate' | 'use'
  /** 目标模式 id；`list` 不需要。 */
  readonly id?: string
  /** `validate` 要校验的候选文件；`-` 表示标准输入。省略时校验已存在的模式。 */
  readonly file?: string
  /** 打印结构化 JSON。 */
  readonly json: boolean
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 sessions 参数。 */
export interface SessionsArgs {  readonly command: 'sessions'
  /** `list` 列出会话；`search` 全文搜索。 */
  readonly action: 'list' | 'search'
  /** search 的查询文本。 */
  readonly query?: string
  /** search 是否打印 JSON。 */
  readonly json: boolean
  /** search 的总命中上限。 */
  readonly limit?: number
  /** search 是否按正则。 */
  readonly regex: boolean
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 search 参数。 */
export interface SearchArgs {
  readonly command: 'search'
  readonly query: string
  readonly home?: string
  readonly profile?: string
  readonly regex: boolean
  readonly limit?: number
}

/** 解析后的 export 参数。 */
export interface ExportArgs {
  readonly command: 'export'
  readonly sessionId: string
  readonly home?: string
  readonly profile?: string
  readonly out?: string
}

/** 解析后的 run 参数。 */
export interface RunArgs {
  readonly command: 'run'
  readonly prompt: string
  readonly json: boolean
  readonly resume: boolean
  readonly yes: boolean
  readonly readOnlyTools: boolean
  readonly telemetry: boolean
  readonly sandbox?: "windows-low"
  /** 会话级 token 预算；由 `--max-*-tokens` 合成。 */
  readonly budget?: SessionBudget
  readonly profile?: string
  readonly dumpProfile: boolean
  readonly dumpConfig: boolean
  readonly dumpConfigSchema: boolean
  readonly sessionId?: string
  readonly provider?: string
  readonly model?: string
  /** Agent 模式 id；省略时用缺省模式（`modes use` 记下的，或内置 react）。 */
  readonly mode?: string
  readonly reasoningEffort?: string
  readonly maxTokens?: number
  readonly temperature?: number
  readonly cwd?: string
  readonly home?: string
  readonly title?: string
}

/** 解析后的 up 参数。 */
export interface UpArgs {
  readonly command: 'up'
  /** web 壳监听端口；0 表示由 web 自己挑一个空闲端口。 */
  readonly port: number
  /** 地址就绪后是否用默认浏览器打开。 */
  readonly browser: boolean
  /** 传给 web 的模型名。 */
  readonly model?: string
  /** 传给 supervisor 的控制面端口；省略时用 supervisor 的缺省 4178。 */
  readonly controlPort?: number
  /** 传给 supervisor 的 hostd 端口；省略时用 supervisor 的缺省 4175。 */
  readonly hostdPort?: number
  readonly home?: string
}

/** 解析后的 fork 参数。 */
export interface ForkArgs {
  readonly command: 'fork'
  readonly sessionId: string
  /** 复制该 seq 前缀（含切点），可落在开放轮次中间。 */
  readonly seq?: number
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 turns 参数。 */
export interface TurnsArgs {
  readonly command: 'turns'
  readonly sessionId: string
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 jobs 参数。 */
export interface JobsArgs {
  readonly command: 'jobs'
  /** `list` 读会话记录里的历史任务；`output` / `kill` 需要活跃的 chat 进程里的注册表。 */
  readonly action: 'list' | 'output' | 'kill'
  /** `output` / `kill` 的目标任务 id。 */
  readonly jobId?: string
  /** `output` 的起始绝对字节偏移。 */
  readonly offset?: number
  /** 打印结构化 JSON。 */
  readonly json: boolean
  /** 要读的会话；缺省取最近一条会话。 */
  readonly sessionId?: string
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 plugins 参数。 */
export interface PluginsArgs {
  readonly command: 'plugins'
  /** 动作：list / install / add / remove / enable / disable / reload。 */
  readonly action: 'list' | 'install' | 'add' | 'remove' | 'enable' | 'disable' | 'reload'
  /** install 的本地目录 / add 的 registry spec；其它动作的插件名。 */
  readonly target?: string
  /** 打印结构化 JSON。 */
  readonly json: boolean
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 tasks 参数。 */
export interface TasksArgs {
  readonly command: 'tasks'
  /** 只看某个任务；省略时列出全部。 */
  readonly id?: string
  /** 只列某个会话 owner 的任务。 */
  readonly sessionId?: string
  readonly json: boolean
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 usage 参数。 */
export interface UsageArgs {
  readonly command: 'usage'
  /** 要统计的会话；缺省取最近一条会话。 */
  readonly sessionId?: string
  /** 打印结构化 JSON，而不是人类可读文本。 */
  readonly json: boolean
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 trace 参数。 */
export interface TraceArgs {
  readonly command: 'trace'
  /** 要投影的会话；缺省取最近一条会话。 */
  readonly sessionId?: string
  /** 打印结构化 JSON，而不是缩进树。 */
  readonly json: boolean
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 replay 参数。 */
export interface ReplayArgs {
  readonly command: 'replay'
  /** 要回放的会话；缺省取最近一条会话。 */
  readonly sessionId?: string
  /** 打印结构化报告，而不是文本报告。 */
  readonly json: boolean
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 settings 参数。 */
export interface SettingsArgs {
  readonly command: 'settings'
  readonly action: 'show' | 'set' | 'unset'
  readonly key?: string
  readonly value?: string
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 providers 参数。 */
export interface ProvidersArgs {
  readonly command: 'providers'
  readonly json: boolean
  /** 是否向每个 provider 的端点发现模型并刷新缓存。 */
  readonly refresh: boolean
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 attachments 参数。 */
export interface AttachmentsArgs {
  readonly command: 'attachments'
  /** 当前只有 `gc`：删除没有被任何会话日志引用的附件。 */
  readonly action: 'gc'
  readonly home?: string
  readonly profile?: string
}

/** 解析后的 eval 参数：夹具目录自带录制，不需要 home/profile。 */
export interface EvalArgs {
  readonly command: 'eval'
  /** 当前只有 `run`：逐个执行夹具子目录。 */
  readonly action: 'run'
  /** 夹具根目录。 */
  readonly dir: string
  /** 打印结构化报告，而不是逐用例文本。 */
  readonly json: boolean
}

/**
 * 解析后的 rpc 参数。
 *
 * stdio 上没有交互 UI，所以只暴露目录、会话与审批开关；模型/生成参数来自
 * profile 的 route 行与 `<home>/llm.json`。
 */
export interface RpcArgs {
  readonly command: 'rpc'
  /** 把 shell 审批设成放行；缺省拒绝。 */
  readonly yes: boolean
  /** 恢复最近会话，而不是新建。 */
  readonly resume: boolean
  /** 打开或创建指定会话。 */
  readonly sessionId?: string
  /** 工具的工作目录。 */
  readonly cwd?: string
  /** base harness home。 */
  readonly home?: string
  /** 能力 profile 名。 */
  readonly profile?: string
}

/** 解析后的 browser 参数：打开一个 http(s) 页面，或对它截图。 */
export interface BrowserArgs {
  readonly command: 'browser'
  /** `open` 取回标题与正文；`shot` 存一张 PNG。 */
  readonly action: 'open' | 'shot'
  /** 目标地址；只接受 http/https。 */
  readonly url: string
  /** 打印结构化 JSON，而不是人类可读文本。 */
  readonly json: boolean
  /** `shot` 的输出路径；省略时写系统临时目录。 */
  readonly out?: string
}

/** 解析后的 profile 参数；三条动作各自必填的字段不同。 */
export type ProfileArgs =
  | {
    readonly command: 'profile'
    readonly action: 'install'
    readonly spec: string
    readonly profile: string
    readonly packageManager: 'npm' | 'pnpm'
    readonly home?: string
  }
  | {
    readonly command: 'profile'
    readonly action: 'remove'
    readonly name: string
    readonly profile: string
    readonly packageManager: 'npm' | 'pnpm'
    readonly home?: string
  }
  | {
    readonly command: 'profile'
    readonly action: 'sync'
    readonly profile: string
    readonly packageManager: 'npm' | 'pnpm'
    readonly home?: string
  }
  | {
    readonly command: 'profile'
    readonly action: 'list'
    readonly profile: string
    readonly home?: string
  }

/** 解析失败或需要帮助时返回的结果。 */
export interface HelpResult {
  readonly help: true
  readonly text: string
}

const HELP = `new-harness <command> [options]
new-harness <profile> [options]   start the entrance declared by the profile entry

Commands:
  <profile>           run the entrance in <home>/profiles/<name>/profile.json:
                      entry chat (default) | web | headless | sdk; acp is not available in this build
  chat                start a chat session
  sessions            list saved sessions
  sessions search <query> [--json] [--limit <n>]  search saved session titles and text
  modes               list agent modes (builtin + <home>/modes/*.md)
  modes show <id> [--json]  print a mode file, or the builtin mode when no file exists
  modes validate <id> [--file <path>|-] [--json]  validate an existing mode or a candidate file
  modes use <id>      make <id> the default mode for new sessions of this profile
  jobs [list] [--session <id>] [--json]  list background jobs recorded in a session log
  jobs output <id> [--offset <n>]  read retained output (live chat session only)
  jobs kill <id>      stop a job (live chat session only)
  plugins [list|install|add|remove|enable|disable|reload] [target] [--json]
                      manage local plugin packages; add installs a registry spec
  tasks [<id>] [--session <id>] [--json]  list durable tasks or one task's history from <home>/tasks
  search <query>      search saved sessions
  export <id>         export a saved session as Markdown
  turns <id>          list turn summaries from a saved session
  usage [--session <id>] [--json]  report token usage and cost from a saved session
  trace [--session <id>] [--json]  print the turn/step/model/tool span tree of a saved session
  replay [--session <id>] [--json]  rebuild every step's model request from a saved session and verify the log
  fork <id>           fork a saved session at a turn boundary (--seq: exact prefix)
  settings [set|unset <key> [value]]  show or change persistent defaults
  providers [--json] [--refresh]  list llm providers, their cached model catalog, active policy and <home>/llm.json diagnostics
  profile install <spec> | remove <name> | sync | list  manage bundle packages in a profile
  run <prompt>        run one non-interactive turn
  up                  start the whole product: supervisor (when no control plane is running) plus the web shell
  attachments gc      delete attachment files that no session log references
  eval run <dir> [--json]  replay fixture cases (session.jsonl + case.json) against a minimal harness
  rpc [options]       serve JSON-RPC 2.0 over stdio (one turn per "run" request)
  browser open <url> [--json]  open an http(s) URL in headless Edge/Chrome and print its text
  browser shot <url> [--out <file>] [--json]  screenshot an http(s) URL to a PNG file

Chat options:
  --resume [id]       resume the latest session, or the given one
  --session <id>      open or create the given session
  --mode <id>         agent mode id (builtin chat/react/plan-execute or <home>/modes/<id>.md)
  --provider <name>   model provider (default: deepseek)
  --model <name>      model name (default: deepseek-chat)
  --reasoning-effort <id>  reasoning effort for this run (overrides profile and llm.json defaults)
  --max-tokens <n>    output token cap for this run (overrides profile and llm.json defaults)
  --max-total-tokens <n>  session token budget (input+output) across the whole session; exceeding it fails the turn
  --max-input-tokens <n>  optional session input-token limit (requires --max-total-tokens)
  --max-output-tokens <n> optional session output-token limit (requires --max-total-tokens)
  --temperature <n>   sampling temperature within [0,2] (overrides profile and llm.json defaults)
  --cwd <dir>         working directory for tools
  --home <dir>        base harness home (default: .harness)
  --title <text>      display title for this session
  --read-only-tools   block tools that modify files or run commands
  --telemetry         append local telemetry to <home>/telemetry.jsonl
  --sandbox <impl>    sandbox implementation: windows-low
  --profile <name>    capability profile from <home>/profiles/<name>/profile.json; a non-default profile keeps its sessions/settings/plugins in that directory (default: default)
  --dump-profile      print the resolved profile as JSON and exit
  --dump-config       print the composed row config (profile + bundles) as JSON and exit
  --dump-config-schema  print the profile.json JSON Schema for the loaded bundles and exit
  --yes               set the ask fallback to allow
  --allow <regex>     allow shell commands matching the regex (repeatable)
  --deny <regex>      deny shell commands matching the regex (repeatable)

Sessions options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose data root to read (default: default)

Search options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose data root to search (default: default)
  --regex             treat the query as a regular expression
  --limit <n>         maximum hits (default: 50)

Export options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose data root to read (default: default)
  --out <file>        write Markdown to a file instead of stdout

Turns options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose data root to read (default: default)

Tasks options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose data root holds tasks (default: default)
  --session <id>      only tasks owned by this session
  --json              print the task array (or one task) as JSON

Usage options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose data root holds sessions and pricing.json (default: default)
  --session <id>      read this session (default: the most recently updated one)
  --json              print { session, currency, models, total, unknownModels, unknownCalls } as JSON

Trace options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose data root to read (default: default)
  --session <id>      read this session (default: the most recently updated one)
  --json              print the span tree as JSON instead of an indented tree

Replay options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose data root to read (default: default)
  --session <id>      replay this session (default: the most recently updated one)
  --json              print the replay report as JSON; exits 1 when any check fails

Fork options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose data root to read (default: default)
  --seq <seq>         copy the event prefix through this seq, inclusive (may cut inside an open turn)

Settings options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose settings.json to read or write (default: default)

Providers options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose llm.json to diagnose (default: default)
  --json              print { profile, providers, warnings } as JSON
  --refresh           ask each provider endpoint for its model catalog and update the cache

Profile options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose directory holds the bundles (default: default)
  --pm <npm|pnpm>     package manager for install/remove/sync (default: npm; pnpm is not exercised here)
  --pnpm              shorthand for --pm pnpm

Attachments options:
  --home <dir>        base harness home (default: .harness)
  --profile <name>    profile whose attachments to clean (default: default)

Eval options:
  --json              print { dir, ok, cases } as JSON; exits 1 when any case fails

Rpc options:
  --home <dir>        base harness home (default: .harness)
  --cwd <dir>         working directory for tools
  --profile <name>    capability profile from <home>/profiles/<name>/profile.json (default: default)
  --session <id>      open or create the given session (default: a new session)
  --resume            resume the latest session instead of creating a new one
  --yes               allow shell commands without approval (default deny)

Browser options:
  --json              print the page or screenshot record as JSON
  --out <file>        screenshot output path (default: a PNG in the system temp directory)
  BROWSER_PATH        environment variable naming the Edge/Chrome executable to use

Run options:
  --home <dir>        base harness home (default: .harness)
  --cwd <dir>         working directory for tools
  --provider <name>   model provider
  --model <name>      model name
  --mode <id>         agent mode id for this run
  --reasoning-effort <id>  reasoning effort for this run
  --max-tokens <n>    output token cap for this run
  --max-total-tokens <n>  session token budget (input+output); exceeding it fails the turn
  --max-input-tokens <n>  optional session input-token limit (requires --max-total-tokens)
  --max-output-tokens <n> optional session output-token limit (requires --max-total-tokens)
  --temperature <n>   sampling temperature within [0,2]
  --session <id>      open or create the given session
  --resume            resume the latest session
  --json              print one JSON event per line (delta/tool/present/action/error/done) instead of plain text
  --read-only-tools   block mutating tools
  --yes               allow shell commands without approval (default deny)
  --profile <name>    capability profile from <home>/profiles/<name>/profile.json; a non-default profile keeps its sessions/settings/plugins in that directory (default: default)
  --dump-profile      print the resolved profile as JSON and exit
  --dump-config       print the composed row config (profile + bundles) as JSON and exit
  --dump-config-schema  print the profile.json JSON Schema for the loaded bundles and exit

Up options:
  --port <n>          web shell port (default 4173; 0 lets the web shell pick a free one)
  --home <dir>        base harness home (default: .harness)
  --no-browser        do not open the default browser once the address is ready
  --model <name>      model name passed to the web shell
  --control-port <n>  supervisor control port (default 4178)
  --hostd-port <n>    hostd port for the supervisor it starts (default 4175)

  -h, --help          show this help
`

/**
 * 解析命令行参数。
 * @param argv - 不含 node 与脚本名的参数。
 * @returns 子命令参数或帮助文本。
 */
export function parseArgs(argv: readonly string[]): ChatArgs | SessionsArgs | ModesArgs | JobsArgs | TasksArgs | PluginsArgs | SearchArgs | ExportArgs | TurnsArgs | UsageArgs | TraceArgs | ReplayArgs | ForkArgs | SettingsArgs | ProvidersArgs | ProfileArgs | RunArgs | AttachmentsArgs | EvalArgs | RpcArgs | BrowserArgs | UpArgs | HelpResult {
  if (argv.includes('-h') || argv.includes('--help') || argv.length === 0) {
    return { help: true, text: HELP }
  }
  const [command, ...rest] = argv
  // 没有子命令、直接以 flag 开头时按 chat 解析：`--profile x --dump-profile` 走这里。
  if (command !== undefined && command.startsWith('-')) return parseChat(argv)
  if (command === 'sessions') return parseSessions(rest)
  if (command === 'modes') return parseModes(rest)
  if (command === 'jobs') return parseJobs(rest)
  if (command === 'plugins') return parsePlugins(rest)
  if (command === 'tasks') return parseTasks(rest)
  if (command === 'search') return parseSearch(rest)
  if (command === 'settings') return parseSettings(rest)
  if (command === 'providers') return parseProviders(rest)
  if (command === 'profile') return parseProfile(rest)
  if (command === 'attachments') return parseAttachments(rest)
  if (command === 'eval') return parseEval(rest)
  if (command === 'fork') return parseFork(rest)
  if (command === 'turns') return parseTurns(rest)
  if (command === 'usage') return parseUsage(rest)
  if (command === 'trace') return parseTrace(rest)
  if (command === 'replay') return parseReplay(rest)
  if (command === 'export') return parseExport(rest)
  if (command === 'run') return parseRun(rest)
  if (command === 'rpc') return parseRpc(rest)
  if (command === 'browser') return parseBrowser(rest)
  if (command === 'up') return parseUp(rest)
  if (command === 'chat') return parseChat(rest)
  throw new Error(`unknown command "${command ?? ''}"; expected "chat", "sessions", "modes", "search", "export", "run", "fork", "turns", "usage", "trace", "replay", "settings", "providers", "attachments", "eval", "rpc", "browser", or "profile"`)
}
