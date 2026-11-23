/**
 * 预设：把 `<home>/presets/<name>.md` 当作一份 system prompt。
 *
 * 预设只是一段文本；它不携带工具、模型或会话配置。名字限制为安全字符，
 * 避免路径穿越。
 *
 * @module @new-harness/preset
 */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 一份预设。 */
export interface Preset {
  /** 预设名，即文件名去掉 `.md`。 */
  readonly name: string
  /** 预设正文。 */
  readonly content: string
  /** 文件绝对路径。 */
  readonly path: string
}

/** 合法名字：字母、数字、点、下划线、短横线，且不以点开头。 */
const NAME_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/

/**
 * 校验预设名。
 * @param name - 用户给的名字。
 */
function assertName(name: string): void {
  if (!NAME_PATTERN.test(name) || name.includes('..')) {
    throw new Error(`invalid preset name "${name}"`)
  }
}

/**
 * 列出某个 home 下的预设。
 * @param home - harness home。
 * @returns 按名字排序的预设。
 */
export async function loadPresets(home: string): Promise<readonly Preset[]> {
  const dir = join(home, 'presets')
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
  const presets: Preset[] = []
  for (const file of names.sort()) {
    if (!file.endsWith('.md')) continue
    const name = file.slice(0, -'.md'.length)
    const path = join(dir, file)
    let content: string
    try {
      content = await readFile(path, 'utf8')
    } catch {
      continue
    }
    const text = content.trim()
    if (text.length === 0) continue
    presets.push({ name, content: text, path })
  }
  return Object.freeze(presets)
}

/**
 * 读取一份预设。
 * @param home - harness home。
 * @param name - 预设名。
 * @returns 预设。
 */
export async function getPreset(home: string, name: string): Promise<Preset> {
  assertName(name)
  const path = join(home, 'presets', `${name}.md`)
  let content: string
  try {
    content = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const available = (await loadPresets(home)).map((preset) => preset.name)
      throw new Error(
        available.length === 0
          ? `preset "${name}" not found; no presets in ${join(home, 'presets')}`
          : `preset "${name}" not found; available: ${available.join(', ')}`,
      )
    }
    throw error
  }
  const text = content.trim()
  if (text.length === 0) throw new Error(`preset "${name}" is empty`)
  return { name, content: text, path }
}
