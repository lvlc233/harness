/**
 * 斜杠命令：`<home>/commands/<name>.md`，正文是 prompt 模板。
 *
 * 可选 front matter 提供 `description`；正文里的 `$ARGUMENTS` 会被替换成
 * 用户输入。没有占位符时，非空参数追加在正文末尾。命令名限制为安全字符。
 *
 * @module @new-harness/command
 */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 一条命令。 */
export interface Command {
  /** 命令名，即文件名去掉 `.md`。 */
  readonly name: string
  /** 一句话说明。 */
  readonly description: string
  /** prompt 模板。 */
  readonly template: string
}

/** 命令名规则：字母、数字、短横线、下划线，不以点开头。 */
const NAME_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/

/**
 * 解析可选 front matter。
 * @param text - 文件全文。
 * @returns description 与正文。
 */
function parse(text: string): { description?: string; body: string } {
  const normalized = text.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { body: normalized.trim() }
  const end = normalized.indexOf('\n---\n', 4)
  if (end < 0) return { body: normalized.trim() }
  const header = normalized.slice(4, end)
  let description: string | undefined
  for (const line of header.split('\n')) {
    const index = line.indexOf(':')
    if (index <= 0) continue
    const key = line.slice(0, index).trim()
    let value = line.slice(index + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (key === 'description' && value.length > 0) description = value
  }
  return { ...(description === undefined ? {} : { description }), body: normalized.slice(end + 5).trim() }
}

/**
 * 加载命令。
 * @param home - harness home。
 * @returns 按名字排序的命令。
 */
export async function loadCommands(home: string): Promise<readonly Command[]> {
  const dir = join(home, 'commands')
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
  const commands: Command[] = []
  for (const file of names.sort()) {
    if (!file.endsWith('.md')) continue
    const name = file.slice(0, -'.md'.length)
    if (!NAME_PATTERN.test(name)) continue
    let text: string
    try {
      text = await readFile(join(dir, file), 'utf8')
    } catch {
      continue
    }
    const { description, body } = parse(text)
    if (body.length === 0) continue
    commands.push({
      name,
      description: description ?? body.split('\n')[0]!.trim(),
      template: body,
    })
  }
  return Object.freeze(commands)
}

/**
 * 把参数展开进模板。
 * @param command - 命令。
 * @param args - 用户输入。
 * @returns 展开后的 prompt。
 */
export function expandCommand(command: Command, args: string): string {
  if (command.template.includes('$ARGUMENTS')) {
    return command.template.split('$ARGUMENTS').join(args).trim()
  }
  return args.trim().length === 0 ? command.template : `${command.template}\n\n${args.trim()}`
}

/**
 * 按名字查找命令。
 * @param commands - 已加载命令。
 * @param name - 命令名。
 * @returns 命令；不存在时 undefined。
 */
export function findCommand(commands: readonly Command[], name: string): Command | undefined {
  return commands.find((command) => command.name === name)
}

/** 命令清单的一行：只有名字与说明，模板留在宿主。 */
export interface CommandSummary {
  /** 命令名。 */
  readonly name: string
  /** 一句话说明。 */
  readonly description: string
}

/**
 * 列命令清单：给界面菜单用，不带模板正文。
 * @param home - harness home。
 * @returns 按名字排序的清单。
 */
export async function listCommandSummaries(home: string): Promise<readonly CommandSummary[]> {
  const commands = await loadCommands(home)
  return Object.freeze(commands.map((command) => ({
    name: command.name,
    description: command.description,
  })))
}

/** 一条以 `/` 开头的消息：命令名 + 后面的参数。 */
const SLASH_TEXT = /^\/(\S+)\s*([\s\S]*)$/

/**
 * 把一条用户文本按命令展开。
 *
 * 这是「`/name args` 变成什么」的唯一实现：CLI 自己调 {@link expandCommand}，
 * 宿主在消息入口调这里。不是已定义命令的文本（`/usr/bin`、单独一个 `/`）
 * 原样返回——它是一条普通消息，不是错误。
 * @param home - harness home。
 * @param text - 用户输入。
 * @returns 交给模型的正文。
 */
export async function expandSlashText(home: string, text: string): Promise<string> {
  const match = SLASH_TEXT.exec(text)
  if (match === null) return text
  const command = findCommand(await loadCommands(home), match[1]!)
  return command === undefined ? text : expandCommand(command, match[2] ?? '')
}
