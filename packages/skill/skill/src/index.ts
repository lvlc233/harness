/**
 * 技能：从 `<dir>/<name>/SKILL.md` 读取说明，按需通过工具加载。
 *
 * SKILL.md 可以带一段简单的 front matter（`---` 包围的 `key: value`），
 * 支持 `name` 与 `description`；没有 name 时用目录名，没有 description 时用
 * 正文第一行。技能正文不自动进 system prompt，只有 `skill_load` 时才返回。
 *
 * @module @new-harness/skill
 */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 一个已加载的技能。 */
export interface Skill {
  /** 技能名；同一目录内唯一。 */
  readonly name: string
  /** 一句话说明。 */
  readonly description: string
  /** 不含 front matter 的正文。 */
  readonly content: string
  /** SKILL.md 的绝对路径。 */
  readonly path: string
}

/** front matter 解析结果。 */
interface Parsed {
  readonly meta: Readonly<Record<string, string>>
  readonly body: string
}

/**
 * 解析可选的 front matter。
 * @param text - 文件全文。
 * @returns 元数据与正文。
 */
function parseFrontMatter(text: string): Parsed {
  const normalized = text.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { meta: {}, body: normalized.trim() }
  const end = normalized.indexOf('\n---\n', 4)
  if (end < 0) return { meta: {}, body: normalized.trim() }
  const header = normalized.slice(4, end)
  const meta: Record<string, string> = {}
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
    if (key.length > 0 && value.length > 0) meta[key] = value
  }
  return { meta, body: normalized.slice(end + 5).trim() }
}

/**
 * 从目录加载技能。
 * @param dir - 技能根目录；不存在时返回空数组。
 * @returns 按名字排序的技能。
 */
export async function loadSkills(dir: string): Promise<readonly Skill[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
  const skills: Skill[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const path = join(dir, entry.name, 'SKILL.md')
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const { meta, body } = parseFrontMatter(text)
    if (body.length === 0) continue
    const name = meta.name ?? entry.name
    const description = meta.description ?? body.split('\n')[0]!.trim()
    skills.push({ name, description, content: body, path })
  }
  // 同名时保留排序后的第一个，避免不确定的覆盖。
  const unique = new Map<string, Skill>()
  for (const skill of skills.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!unique.has(skill.name)) unique.set(skill.name, skill)
  }
  return Object.freeze([...unique.values()])
}

/**
 * 挂载技能工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param skills - 已加载的技能。
 * @returns 移除这些工具的 disposer。
 */
export function mountSkillTools(ctx: Context, skills: readonly Skill[]): () => void {
  const byName = new Map(skills.map((skill) => [skill.name, skill]))
  const disposers: Array<() => void> = []

  const listTool: ToolDefinition = {
    name: 'skill_list',
    description: 'List available skills with their descriptions.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: (): ToolResult => ({
      content: skills.length === 0
        ? '(no skills)'
        : skills.map((skill) => `- ${skill.name}: ${skill.description}`).join('\n'),
    }),
  }

  const loadTool: ToolDefinition = {
    name: 'skill_load',
    description: 'Load the full instructions of a skill by name.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Skill name from skill_list.' } },
      required: ['name'],
      additionalProperties: false,
    },
    execute: (input): ToolResult => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const name = (input as Record<string, unknown>).name
      if (typeof name !== 'string' || name.length === 0) throw new Error('"name" must be a non-empty string')
      const skill = byName.get(name)
      if (skill === undefined) throw new Error(`unknown skill "${name}"`)
      return { content: skill.content }
    },
  }

  disposers.push(ctx.tools.declare(listTool))
  disposers.push(ctx.tools.declare(loadTool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
