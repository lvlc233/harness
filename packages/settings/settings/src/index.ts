/**
 * 宿主设置：`<home>/settings.json` 里保存默认 provider/model/preset/cwd。
 *
 * 只认识少量键；未知键直接报错，避免拼写错误被静默忽略。加载失败（JSON
 * 损坏或类型不对）也报错，不做兜底猜测。
 *
 * @module @new-harness/settings
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 持久化设置。 */
export interface Settings {
  /** 默认模型 provider。 */
  readonly provider?: string
  /** 默认模型名。 */
  readonly model?: string
  /** 默认 preset 名。 */
  readonly preset?: string
  /** 默认工作目录。 */
  readonly cwd?: string
}

/** 允许的键。 */
export const SETTING_KEYS = ['provider', 'model', 'preset', 'cwd'] as const

const KEYS = SETTING_KEYS

/**
 * 校验一个设置对象。
 * @param raw - 解析出的 JSON。
 * @returns 规范化设置。
 */
function validate(raw: unknown): Settings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('settings must be a JSON object')
  }
  const value = raw as Record<string, unknown>
  for (const key of Object.keys(value)) {
    if (!KEYS.includes(key as typeof KEYS[number])) {
      throw new Error(`unknown setting "${key}"; expected one of ${KEYS.join(', ')}`)
    }
    if (typeof value[key] !== 'string' || (value[key] as string).length === 0) {
      throw new Error(`setting "${key}" must be a non-empty string`)
    }
  }
  return Object.freeze({
    ...(value.provider === undefined ? {} : { provider: value.provider as string }),
    ...(value.model === undefined ? {} : { model: value.model as string }),
    ...(value.preset === undefined ? {} : { preset: value.preset as string }),
    ...(value.cwd === undefined ? {} : { cwd: value.cwd as string }),
  })
}

/**
 * 读取设置；文件不存在时返回空对象。
 * @param home - harness home。
 * @returns 设置。
 */
export async function loadSettings(home: string): Promise<Settings> {
  const path = join(home, 'settings.json')
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze({})
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`settings "${path}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  return validate(parsed)
}

/**
 * 合并并写入设置。
 * @param home - harness home。
 * @param patch - 要覆盖的键；值为 undefined 表示删除。
 * @returns 写入后的设置。
 */
export async function saveSettings(home: string, patch: Partial<Record<keyof Settings, string | undefined>>): Promise<Settings> {
  const current = await loadSettings(home)
  const merged: Record<string, string> = { ...current }
  for (const key of KEYS) {
    const value = patch[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`setting "${key}" must be a non-empty string`)
    }
    merged[key] = value
  }
  const next = validate(merged)
  await mkdir(home, { recursive: true })
  await writeFile(join(home, 'settings.json'), JSON.stringify(next, null, 2) + '\n', 'utf8')
  return next
}

/**
 * 删除一个设置键。
 * @param home - harness home。
 * @param key - 要删除的键。
 * @returns 写入后的设置。
 */
export async function unsetSetting(home: string, key: keyof Settings): Promise<Settings> {
  const current = await loadSettings(home)
  const next = { ...current }
  delete next[key]
  await mkdir(home, { recursive: true })
  await writeFile(join(home, 'settings.json'), JSON.stringify(next, null, 2) + '\n', 'utf8')
  return Object.freeze(next)
}
