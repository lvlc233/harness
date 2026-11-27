/**
 * 预设：`<home>/presets/<name>.md` 是一个人可读的“agent 模式”定义。
 *
 * 正文是 system prompt；可选 front matter 选择 provider/model、工具 allow/deny、
 * 只读策略与最大步数。没有 front matter 的旧文件仍然只作为 prompt。
 *
 * @module @new-harness/preset
 */

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

/** 预设里的工具策略。 */
export interface PresetTools {
  /** 只允许的工具名。 */
  readonly allow?: readonly string[]
  /** 拒绝的工具名；优先于 allow。 */
  readonly deny?: readonly string[]
  /** 未命中时的默认决定；默认 `deny`。 */
  readonly fallback?: 'allow' | 'deny'
}

/** 预设里的审批规则。 */
export interface PresetApproval {
  /** 允许的命令正则。 */
  readonly allow?: readonly string[]
  /** 拒绝的命令正则；优先于 allow。 */
  readonly deny?: readonly string[]
}

/** 一份 agent 模式预设。 */
export interface Preset {
  /** 预设名，即文件名去掉 `.md`。 */
  readonly name: string
  /** system prompt 正文。 */
  readonly content: string
  /** 文件绝对路径。 */
  readonly path: string
  /** 一句话说明；用于列表。 */
  readonly description?: string
  /** 覆盖默认模型 provider。 */
  readonly provider?: string
  /** 覆盖默认模型名。 */
  readonly model?: string
  /** 工具 allow/deny。 */
  readonly tools?: PresetTools
  /** 是否只读：只允许读取类与无副作用工具。 */
  readonly readOnly?: boolean
  /** 单轮最大步数。 */
  readonly maxSteps?: number
  /** 本地 sandbox 拒绝的命令子串。 */
  readonly sandboxDeny?: readonly string[]
  /** OS 级 subprocess sandbox；目前只支持 windows-low。 */
  readonly sandbox?: 'windows-low'
  /** 该模式的命令审批规则。 */
  readonly approval?: PresetApproval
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
 * 把未知值读成字符串数组。
 * @param value - front matter 里的值。
 * @param field - 字段名，用于报错。
 * @returns 字符串数组。
 */
function stringList(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new Error(`preset field "${field}" must be an array of non-empty strings`)
  }
  return Object.freeze(value as string[])
}

/**
 * 解析一份预设文件。
 * @param name - 预设名。
 * @param path - 文件路径。
 * @param raw - 文件内容。
 * @returns 预设。
 */
function parsePreset(name: string, path: string, raw: string): Preset {
  const normalized = raw.replace(/\r\n/g, '\n')
  let meta: Record<string, unknown> = {}
  let body = normalized
  if (normalized.startsWith('---\n')) {
    const end = normalized.indexOf('\n---\n', 4)
    if (end < 0) throw new Error(`preset "${name}" has an unclosed front matter block`)
    const parsed: unknown = parseYaml(normalized.slice(4, end))
    if (parsed !== null && parsed !== undefined) {
      if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`preset "${name}" front matter must be a mapping`)
      }
      meta = parsed as Record<string, unknown>
    }
    body = normalized.slice(end + 5)
  }
  const content = body.trim()
  if (content.length === 0) throw new Error(`preset "${name}" is empty`)

  const description = meta.description === undefined ? undefined : String(meta.description)
  if (meta.provider !== undefined && (typeof meta.provider !== 'string' || meta.provider.length === 0)) {
    throw new Error(`preset "${name}" field "provider" must be a non-empty string`)
  }
  if (meta.model !== undefined && (typeof meta.model !== 'string' || meta.model.length === 0)) {
    throw new Error(`preset "${name}" field "model" must be a non-empty string`)
  }
  if (meta.readOnly !== undefined && typeof meta.readOnly !== 'boolean') {
    throw new Error(`preset "${name}" field "readOnly" must be a boolean`)
  }
  if (
    meta.maxSteps !== undefined
    && (typeof meta.maxSteps !== 'number' || !Number.isInteger(meta.maxSteps) || meta.maxSteps < 1)
  ) {
    throw new Error(`preset "${name}" field "maxSteps" must be a positive integer`)
  }
  if (meta.sandboxDeny !== undefined) {
    stringList(meta.sandboxDeny, 'sandboxDeny')
  }
  if (meta.sandbox !== undefined && meta.sandbox !== 'windows-low') {
    throw new Error(`preset "${name}" field "sandbox" must be "windows-low"`)
  }
  let approval: PresetApproval | undefined
  if (meta.approval !== undefined) {
    if (typeof meta.approval !== 'object' || meta.approval === null || Array.isArray(meta.approval)) {
      throw new Error(`preset "${name}" field "approval" must be a mapping`)
    }
    const value = meta.approval as Record<string, unknown>
    const compile = (patterns: readonly string[], field: string): readonly string[] => {
      for (const pattern of patterns) {
        try {
          new RegExp(pattern)
        } catch {
          throw new Error(`preset "${name}" field "${field}" contains an invalid regular expression: ${pattern}`)
        }
      }
      return patterns
    }
    approval = Object.freeze({
      ...(value.allow === undefined
        ? {}
        : { allow: compile(stringList(value.allow, 'approval.allow'), 'approval.allow') }),
      ...(value.deny === undefined
        ? {}
        : { deny: compile(stringList(value.deny, 'approval.deny'), 'approval.deny') }),
    })
  }
  let tools: PresetTools | undefined
  if (meta.tools !== undefined) {
    if (typeof meta.tools !== 'object' || meta.tools === null || Array.isArray(meta.tools)) {
      throw new Error(`preset "${name}" field "tools" must be a mapping`)
    }
    const value = meta.tools as Record<string, unknown>
    tools = Object.freeze({
      ...(value.allow === undefined ? {} : { allow: stringList(value.allow, 'tools.allow') }),
      ...(value.deny === undefined ? {} : { deny: stringList(value.deny, 'tools.deny') }),
      ...(value.fallback === undefined
        ? {}
        : value.fallback === 'allow' || value.fallback === 'deny'
          ? { fallback: value.fallback }
          : (() => { throw new Error(`preset "${name}" field "tools.fallback" must be "allow" or "deny"`) })()),
    })
  }

  return {
    name,
    content,
    path,
    ...(description === undefined ? {} : { description }),
    ...(meta.provider === undefined ? {} : { provider: meta.provider as string }),
    ...(meta.model === undefined ? {} : { model: meta.model as string }),
    ...(tools === undefined ? {} : { tools }),
    ...(meta.readOnly === undefined ? {} : { readOnly: meta.readOnly as boolean }),
    ...(meta.maxSteps === undefined ? {} : { maxSteps: meta.maxSteps as number }),
    ...(meta.sandboxDeny === undefined ? {} : { sandboxDeny: stringList(meta.sandboxDeny, 'sandboxDeny') }),
    ...(meta.sandbox === undefined ? {} : { sandbox: meta.sandbox as 'windows-low' }),
    ...(approval === undefined ? {} : { approval }),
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
    let raw: string
    try {
      raw = await readFile(path, 'utf8')
    } catch {
      continue
    }
    try {
      presets.push(parsePreset(name, path, raw))
    } catch (error) {
      // 列表跳过空文件；读取指定预设时仍然报错。
      if (error instanceof Error && / is empty$/.test(error.message)) continue
      throw error
    }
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
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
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
  return parsePreset(name, path, raw)
}

/**
 * 读取一份预设的原始文本，供编辑器使用。
 * @param home - harness home。
 * @param name - 预设名。
 * @returns 文件原文。
 */
export async function readPresetFile(home: string, name: string): Promise<string> {
  assertName(name)
  return await readFile(join(home, 'presets', `${name}.md`), 'utf8')
}

/**
 * 写入或覆盖一份预设。
 * @param home - harness home。
 * @param name - 预设名。
 * @param content - 完整文件内容（含可选 front matter）。
 * @returns 解析后的预设。
 */
export async function writePreset(home: string, name: string, content: string): Promise<Preset> {
  assertName(name)
  const path = join(home, 'presets', `${name}.md`)
  const preset = parsePreset(name, path, content)
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(path, content, 'utf8')
  return preset
}

/**
 * 删除一份预设。
 * @param home - harness home。
 * @param name - 预设名。
 * @returns 是否删除了文件。
 */
export async function deletePreset(home: string, name: string): Promise<boolean> {
  assertName(name)
  try {
    await rm(join(home, 'presets', `${name}.md`))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}