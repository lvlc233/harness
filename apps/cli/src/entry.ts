/**
 * profile 入口分派：`new-harness <profile>` 按清单的 `entry` 决定启动哪个宿主。
 *
 * 五个入口里 `chat` 是缺省，直接交回调用方走现有 chat 流程；`web` / `headless`
 * / `sdk` 由注入的 `EntryHosts` 执行——真实实现在 `bin.ts` 里动态 import 各入口
 * 包，测试注入记录调用的假实现。`acp` 是保留值：清单可以写，但当前构建没有
 * 对应实现，这里明确报错，不静默回落到 chat。
 *
 * 这里只做参数归类与分派，不组装 harness，也不 import 任何入口包。
 *
 * @module @new-harness/cli/entry
 */

import { basename } from 'node:path'
import { resolveHarnessHome } from '@new-harness/home-paths'
import { PROFILE_ENTRIES, profileDataHome } from '@new-harness/profile'
import type { ProfileEntry, ResolvedProfile } from '@new-harness/profile'

export type { ProfileEntry }

/** 带一个值的入口选项；解析位置参数时跳过它们后面的值。 */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--home',
  '--cwd',
  '--port',
  '--token',
  '--model',
  '--mode',
  '--title',
  '--profile',
  '--reasoning-effort',
  '--max-tokens',
  '--temperature',
])

/** 入口分派上下文：hosts 用它拿 profile、目录与透传参数。 */
export interface EntryContext {
  /** 解析后的 profile，含 `entry` 与最终行。 */
  readonly profile: ResolvedProfile
  /** profile 目录名，即 `<baseHome>/profiles/<name>` 的 `<name>`。 */
  readonly profileName: string
  /** base home，`profiles/` 的容器。 */
  readonly baseHome: string
  /** profile 的运行时数据根：default 是 base home，其它是 profile 目录。 */
  readonly dataHome: string
  /** 工作目录：`--cwd` 覆盖，缺省进程目录。 */
  readonly cwd: string
  /** profile 名之后的原始参数；各入口自己解析 `--port` 等选项。 */
  readonly args: readonly string[]
}

/** 三类非 chat 入口的实现；真实实现动态 import 入口包，测试注入假实现。 */
export interface EntryHosts {
  /**
   * 启动 Web 宿主。
   * @param ctx - 入口上下文。
   * @returns 宿主关闭后 resolve。
   */
  web(ctx: EntryContext): Promise<void>
  /**
   * 跑一轮 headless 并把结果写到 stdout。
   * @param ctx - 入口上下文。
   * @returns 本轮结束后 resolve。
   */
  headless(ctx: EntryContext): Promise<void>
  /**
   * 打开 SDK 的简单 REPL。
   * @param ctx - 入口上下文。
   * @returns REPL 退出、客户端释放后 resolve。
   */
  sdk(ctx: EntryContext): Promise<void>
}

/**
 * 取一个入口选项的值。
 * @param argv - profile 名之后的原始参数。
 * @param flag - 选项名，例如 `--home`。
 * @returns 值；没写或后面紧跟另一个选项时为 undefined。
 */
export function entryArg(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  if (index < 0) return undefined
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) return undefined
  return value
}

/**
 * 取入口的位置参数，跳过选项及其值。
 *
 * 用于 headless：`new-harness <profile> "explain the build" --home dir` 里的 prompt 是
 * 唯一的非选项词。
 *
 * @param argv - profile 名之后的原始参数。
 * @returns 位置参数，保持原顺序。
 */
export function entryPositional(argv: readonly string[]): string[] {
  const positional: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (!arg.startsWith('-')) {
      positional.push(arg)
      continue
    }
    if (VALUE_FLAGS.has(arg)) index += 1
  }
  return positional
}

/**
 * 解析 base home：`--home` 优先，缺省按环境变量与 cwd 推导。
 * @param argv - 入口参数（可以带 profile 名之外的任意选项）。
 * @param env - 环境变量；缺省 `process.env`。
 * @param cwd - 工作目录；缺省 `process.cwd()`。
 * @returns base home，`profiles/` 的容器。
 */
export function entryBaseHome(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  return entryArg(argv, '--home') ?? resolveHarnessHome(env, cwd)
}

/**
 * 取 profile 的目录名：`dir` 的 basename。
 *
 * 数据根与 Web 的 `--profile` 都要目录名，而不是清单里的 `name` 覆盖——清单可以
 * 改名，文件系统位置不会跟着变。`dir` 缺失时（手写对象）回退清单名。
 *
 * @param profile - 解析后的 profile。
 * @returns 目录名。
 */
function profileDirectoryName(profile: ResolvedProfile): string {
  if (profile.dir === undefined) return profile.name
  const name = basename(profile.dir)
  return name === '' ? profile.name : name
}

/**
 * 按 `profile.entry` 分派入口。
 *
 * `chat` 立即返回，由调用方继续走现有 chat 流程；`web` / `headless` / `sdk` 调
 * 对应的 host；`acp` 抛错说明本构建没有它；未知值列出合法值后抛错。`entry` 在
 * `loadProfile()` 已经校验过，未知值只可能来自手写对象或旧调用方。
 *
 * @param profile - 解析后的 profile。
 * @param argv - profile 名之后的原始参数，透传给 host。
 * @param hosts - 入口实现；bin 传真实实现，测试传假实现。
 * @returns 入口结束后 resolve；`chat` 立即 resolve。
 */
export async function launchProfile(
  profile: ResolvedProfile,
  argv: readonly string[],
  hosts: EntryHosts,
): Promise<void> {
  const entry = profile.entry ?? 'chat'
  if (entry === 'chat') return
  const profileName = profileDirectoryName(profile)
  const baseHome = entryBaseHome(argv)
  const context: EntryContext = {
    profile,
    profileName,
    baseHome,
    dataHome: profileDataHome(baseHome, profileName),
    cwd: entryArg(argv, '--cwd') ?? process.cwd(),
    args: argv,
  }
  if (entry === 'web') {
    await hosts.web(context)
    return
  }
  if (entry === 'headless') {
    await hosts.headless(context)
    return
  }
  if (entry === 'sdk') {
    await hosts.sdk(context)
    return
  }
  if (entry === 'acp') {
    throw new Error('profile entry "acp" is not available in this build')
  }
  throw new Error(`unknown profile entry ${JSON.stringify(entry)}; expected ${PROFILE_ENTRIES.join(', ')}`)
}
