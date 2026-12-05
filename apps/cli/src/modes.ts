/**
 * `modes` 子命令与 CLI 系入口的缺省模式。
 *
 * 模式的本体在 `@new-harness/mode`：`<home>/modes/<id>.md` 覆盖内置模式。这里
 * 只做 CLI 面：列出、读原文、校验、以及把“缺省模式”记在 `<home>/mode` 一行里。
 *
 * 缺省模式只影响**新会话创建时的选择**：核心没有运行时的 setMode，已打开的会话
 * 带着自己的模式，`modes use` 不会假装把正在跑的会话换掉。`chat`/`run`/`tui`/web
 * 入口在没有显式 `--mode` 时读这个文件。
 *
 * @module @new-harness/cli/modes
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertOrganizationCapabilities, builtinMode, formatMode, loadMode, loadModes, modeFile, parseModeText } from '@new-harness/mode'
import type { AgentMode } from '@new-harness/mode'
import type { ModesArgs } from './args.ts'

/** CLI 系入口的缺省模式文件名（相对 profile 数据根）。 */
export const DEFAULT_MODE_FILE = 'mode'

/**
 * 读 CLI 系入口的缺省模式 id。
 * @param home - profile 数据根。
 * @returns 模式 id；文件不存在、为空或读不动时为 undefined（不猜）。
 */
export async function readDefaultMode(home: string): Promise<string | undefined> {
  const text = await readFile(join(home, DEFAULT_MODE_FILE), 'utf8').catch(() => undefined)
  if (text === undefined) return undefined
  const id = text.trim()
  return id === '' ? undefined : id
}

/**
 * 写入 CLI 系入口的缺省模式 id。
 * @param home - profile 数据根。
 * @param id - 已校验的模式 id。
 */
export async function writeDefaultMode(home: string, id: string): Promise<void> {
  await mkdir(home, { recursive: true })
  await writeFile(join(home, DEFAULT_MODE_FILE), `${id}\n`, 'utf8')
}

/**
 * 把一段模式文本校验成模式对象；id 必须与请求一致。
 * @param id - 请求里的模式 id。
 * @param content - 文件原文。
 * @returns 已规范化的模式。
 */
export function validateModeText(id: string, content: string): AgentMode {
  const mode = parseModeText(content, `mode "${id}"`)
  if (mode.id !== id) {
    throw new Error(`mode id "${mode.id}" must match the requested id "${id}"`)
  }
  assertOrganizationCapabilities(mode)
  return mode
}

/**
 * 读一个模式的原文：文件优先，回落到内置模式的规范化文本。
 * @param home - profile 数据根。
 * @param id - 模式 id。
 * @returns 原文与是否内置；未知 id 时为 undefined。
 */
async function modeContent(home: string, id: string): Promise<{ content: string; builtin: boolean } | undefined> {
  const file = modeFile(home, id)
  const text = await readFile(file, 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (text !== undefined) return { content: text, builtin: false }
  const builtin = builtinMode(id)
  if (builtin === undefined) return undefined
  return { content: formatMode(builtin), builtin: true }
}

/**
 * 把模式压成人类可读的多行摘要。
 * @param mode - 已规范化的模式。
 * @param builtin - 是否是内置模式。
 * @returns 多行文本，不含结尾换行。
 */
export function renderMode(mode: AgentMode, builtin: boolean): string {
  const lines = [`mode ${mode.id}${builtin ? ' (builtin)' : ''}`]
  if (mode.description !== undefined) lines.push(`  ${mode.description}`)
  const capabilities = Object.entries(mode.capabilities)
    .map(([capability, requirement]) => `${capability}${requirement.required ? '=required' : ''}`)
  lines.push(`  capabilities: ${capabilities.length === 0 ? '(none)' : capabilities.join(', ')}`)
  if (mode.organization.kind === 'sequence') {
    const phases = mode.organization.phases.map((phase) => `${phase.id}:${phase.organization.kind}`)
    lines.push(`  organization: sequence (${phases.join(' → ')})`)
  } else {
    lines.push(`  organization: ${mode.organization.kind}`)
  }
  if (mode.policies?.planning !== undefined) lines.push(`  policies: planning=${mode.policies.planning}`)
  if (mode.prompt !== undefined) lines.push(`  prompt: ${mode.prompt}`)
  return lines.join('\n')
}

/**
 * 把 JSON 载荷写给调用方。
 * @param out - 输出回调。
 * @param value - 任意可序列化值。
 */
function writeJson(out: (text: string) => void, value: unknown): void {
  out(`${JSON.stringify(value, null, 2)}\n`)
}

/**
 * 执行 `modes` 子命令。
 *
 * 未知 id 与不合法的模式文本都按失败退出（退出码 1），错误写到同一条输出上，
 * 便于脚本一起判断。
 * @param args - 解析后的参数。
 * @param dataHome - profile 数据根。
 * @param out - 输出回调（stdout）。
 * @param readStdin - 读全部标准输入的实现；`modes validate --file -` 使用。
 * @returns 进程退出码。
 */
export async function runModes(
  args: ModesArgs,
  dataHome: string,
  out: (text: string) => void,
  readStdin: () => Promise<string> = async () => {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks).toString('utf8')
  },
): Promise<number> {
  if (args.action === 'list') {
    const modes = await loadModes(dataHome)
    if (args.json) {
      const rows = []
      for (const mode of modes) {
        const detail = await modeContent(dataHome, mode.id)
        rows.push({
          id: mode.id,
          ...(mode.description === undefined ? {} : { description: mode.description }),
          builtin: detail?.builtin === true,
        })
      }
      writeJson(out, { modes: rows })
      return 0
    }
    if (modes.length === 0) {
      out(`no modes in ${dataHome}/modes\n`)
      return 0
    }
    for (const mode of modes) {
      const detail = await modeContent(dataHome, mode.id)
      const builtin = detail?.builtin === true ? ' (builtin)' : ''
      const description = mode.description === undefined ? '' : `  ${mode.description}`
      out(`${mode.id}${builtin}  ${mode.organization.kind}${description}\n`)
    }
    return 0
  }

  if (args.id === undefined) {
    out(`modes ${args.action} needs a mode id\n`)
    return 2
  }

  if (args.action === 'show') {
    const detail = await modeContent(dataHome, args.id)
    if (detail === undefined) {
      out(`unknown agent mode "${args.id}": no builtin mode and no file at ${modeFile(dataHome, args.id)}\n`)
      return 1
    }
    if (args.json) {
      const mode = await loadMode(dataHome, args.id)
      writeJson(out, { mode, builtin: detail.builtin, content: detail.content })
      return 0
    }
    out(`${detail.content}\n`)
    return 0
  }

  if (args.action === 'validate') {
    try {
      const mode = args.file === undefined
        ? await loadMode(dataHome, args.id)
        : validateModeText(args.id, args.file === '-' ? await readStdin() : await readFile(args.file, 'utf8'))
      if (args.json) {
        writeJson(out, { ok: true, mode })
      } else {
        const detail = await modeContent(dataHome, args.id)
        out(`valid: ${mode.id}\n${renderMode(mode, detail?.builtin === true)}\n`)
      }
      return 0
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (args.json) writeJson(out, { ok: false, id: args.id, error: message })
      else out(`invalid: ${message}\n`)
      return 1
    }
  }

  // use：只记缺省模式，不改任何已打开的会话。
  try {
    const mode = await loadMode(dataHome, args.id)
    await writeDefaultMode(dataHome, mode.id)
    if (args.json) writeJson(out, { mode: mode.id, file: join(dataHome, DEFAULT_MODE_FILE) })
    else out(`default mode: ${mode.id}\nnext sessions use it; pass --mode to override for one run\n`)
    return 0
  } catch (error) {
    out(`invalid: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
