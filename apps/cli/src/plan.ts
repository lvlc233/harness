/**
 * CLI 的 `/plan` 命令解析：把一行输入映射成「进入 / 退出 / 进入并发送消息」。
 *
 * 纯函数，不读进程状态；REPL 与测试共用同一份规则，避免两处各写一份前缀匹配。
 *
 * @module @new-harness/cli/plan
 */

/** 一行输入里的 `/plan` 命令。 */
export type PlanCommand =
  | { readonly kind: 'on' }
  | { readonly kind: 'off' }
  | { readonly kind: 'message'; readonly message: string }

/**
 * 解析一行输入里的 `/plan` 命令。
 *
 * 规则：`/plan` 进入计划模式；`/plan off` 退出；`/plan <message>` 进入并发一条
 * 普通消息；其它输入（包括 `/planfoo`、以 `/` 开头的自定义命令）返回 undefined，
 * 交给后面的处理。大小写敏感，与内置命令风格一致。
 * @param line - 用户输入的一行。
 * @returns 解析出的命令；不是 `/plan` 命令时为 undefined。
 */
export function parsePlanCommand(line: string): PlanCommand | undefined {
  const match = /^\/plan(?:\s+([\s\S]*))?$/.exec(line.trim())
  if (match === null) return undefined
  const rest = (match[1] ?? '').trim()
  if (rest === '') return { kind: 'on' }
  if (rest === 'off') return { kind: 'off' }
  return { kind: 'message', message: rest }
}
