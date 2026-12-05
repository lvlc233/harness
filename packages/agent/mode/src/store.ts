/**
 * 模式文件的读写：`<home>/modes/<id>.md`。
 *
 * 读取按需：`loadMode(home, id)` 只读目标文件，一个坏掉的无关文件不会阻止本次
 * 运行；`loadModes(home)` 列出全部（内置 + 文件），任一文件不合法都失败关闭。
 * 同名文件覆盖内置模式；文件名必须与 front matter 的 id 一致。
 *
 * @module @new-harness/mode/store
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { builtinMode, builtinModes, DEFAULT_MODE_ID } from './builtins.ts'
import { formatMode, parseMode } from './frontmatter.ts'
import type { AgentMode } from './types.ts'
import { normalizeMode } from './validate.ts'

/** 模式目录相对 home 的路径。 */
export const MODE_DIR = 'modes'

/**
 * 一个模式的存储路径。
 * @param home - harness home。
 * @param id - 模式 id。
 * @returns `<home>/modes/<id>.md`。
 */
export function modeFile(home: string, id: string): string {
  return join(home, MODE_DIR, `${id}.md`)
}

/**
 * 从文件里读一个模式；文件名必须与 id 一致。
 * @param path - 模式文件路径。
 * @returns 已规范化的模式。
 */
export async function readModeFile(path: string): Promise<AgentMode> {
  const text = await readFile(path, 'utf8')
  const mode = parseMode(text, path)
  const expected = basename(path, '.md')
  if (mode.id !== expected) {
    throw new Error(`${path}: mode id "${mode.id}" must match the file name "${expected}"`)
  }
  return mode
}

/**
 * 按 id 加载一个模式：同名文件覆盖内置模式。
 *
 * 文件不存在时回落到内置模式；既不是内置、也没有文件时失败关闭（不猜）。
 * @param home - harness home。
 * @param id - 模式 id。
 * @returns 已规范化的模式。
 */
export async function loadMode(home: string, id: string): Promise<AgentMode> {
  try {
    return await readModeFile(modeFile(home, id))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const builtin = builtinMode(id)
  if (builtin !== undefined) return builtin
  throw new Error(`unknown agent mode "${id}": no builtin mode and no file at ${modeFile(home, id)}`)
}

/**
 * 列出 `<home>/modes/` 下的模式文件。
 * @param home - harness home。
 * @returns 文件名（含 `.md`）；目录不存在时为空数组。
 */
async function listModeFiles(home: string): Promise<readonly string[]> {
  try {
    return (await readdir(join(home, MODE_DIR)))
      .filter((name) => name.endsWith('.md'))
      .sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
}

/**
 * 列出全部模式：内置模式被同名文件覆盖，其余文件作为自定义模式追加。
 * @param home - harness home。
 * @returns 按 id 排序的模式列表。
 */
export async function loadModes(home: string): Promise<readonly AgentMode[]> {
  const modes = new Map<string, AgentMode>(builtinModes.map((mode) => [mode.id, mode]))
  for (const name of await listModeFiles(home)) {
    const mode = await readModeFile(join(home, MODE_DIR, name))
    modes.set(mode.id, mode)
  }
  return Object.freeze([...modes.values()].sort((left, right) => left.id.localeCompare(right.id)))
}

/**
 * 把一个模式写进 `<home>/modes/<id>.md`。
 *
 * 写入前重新规范化（调用方可能传了未冻结或含未知字段的对象），因此写出的文件
 * 一定能被 {@link readModeFile} 读回。
 * @param home - harness home。
 * @param mode - 要写入的模式。
 * @returns 写入的文件路径。
 */
export async function writeMode(home: string, mode: AgentMode): Promise<string> {
  const normalized = normalizeMode(mode, { source: mode.id === '' ? 'agent mode' : `mode "${mode.id}"` })
  await mkdir(join(home, MODE_DIR), { recursive: true })
  const path = modeFile(home, normalized.id)
  await writeFile(path, formatMode(normalized), 'utf8')
  return path
}

/**
 * 解析一个模式文件文本（供测试或宿主预览用）。
 * @param text - 文件全文。
 * @param source - 错误消息里的来源标签。
 * @returns 已规范化的模式。
 */
export function parseModeText(text: string, source = 'agent mode'): AgentMode {
  return parseMode(text, source)
}

/**
 * 缺省模式：文件覆盖内置，缺文件时回落到内置 `react`。
 * @param home - harness home。
 * @returns 缺省模式。
 */
export async function defaultMode(home: string): Promise<AgentMode> {
  return await loadMode(home, DEFAULT_MODE_ID)
}
