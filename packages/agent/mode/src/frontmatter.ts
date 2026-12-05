/**
 * 模式文件的文本协议：`<home>/modes/<name>.md` 的 front matter 与正文。
 *
 * front matter 只有五个字段：`id` / `description` / `capabilities` /
 * `organization` / `policies`；正文是 `prompt`。没有 front matter、出现未知字段
 * （含旧的 `skeleton`、`nodes`、`model`、`tools`）或 id 与文件名不一致都失败关闭。
 *
 * @module @new-harness/mode/frontmatter
 */

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { CAPABILITY_IDS } from './types.ts'
import type { AgentMode, CapabilityId } from './types.ts'
import { normalizeMode } from './validate.ts'

/** front matter 开头/结尾的分隔线。 */
const DELIMITER = '---'

/**
 * 把模式序列化成文件文本。
 *
 * front matter 的键顺序固定，能力表按 {@link CAPABILITY_IDS} 顺序写，因此同一个
 * 模式每次都得到同一份文本。
 * @param mode - 已规范化的模式。
 * @returns 文件全文，以换行结尾。
 */
export function formatMode(mode: AgentMode): string {
  const capabilities: Record<string, { required: boolean }> = {}
  for (const id of CAPABILITY_IDS) {
    const requirement = mode.capabilities[id as CapabilityId]
    if (requirement !== undefined) capabilities[id] = { required: requirement.required }
  }
  const front: Record<string, unknown> = {
    id: mode.id,
    ...(mode.description === undefined ? {} : { description: mode.description }),
    capabilities,
    organization: mode.organization.kind === 'sequence'
      ? {
        kind: 'sequence',
        phases: mode.organization.phases.map((phase) => ({
          id: phase.id,
          organization: phase.organization.kind,
        })),
      }
      : mode.organization.kind,
    ...(mode.policies === undefined ? {} : { policies: mode.policies }),
  }
  // yaml.stringify 以换行结尾；拼出来的文件在 front matter 与正文之间留一个空行。
  const header = stringifyYaml(front, { lineWidth: 0 }).trimEnd()
  const body = mode.prompt === undefined ? '' : `\n\n${mode.prompt}`
  return `${DELIMITER}\n${header}\n${DELIMITER}${body}\n`
}

/**
 * 拆出 front matter 与正文。
 * @param text - 文件全文。
 * @param source - 错误消息里的来源标签。
 * @returns front matter 文本与正文。
 */
function splitFrontMatter(text: string, source: string): { header: string; body: string } {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines[0]?.trim() !== DELIMITER) {
    throw new Error(`${source}: mode file must start with a front matter block (${DELIMITER})`)
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === DELIMITER)
  if (end < 0) {
    throw new Error(`${source}: front matter block is not closed with ${DELIMITER}`)
  }
  return {
    header: lines.slice(1, end).join('\n'),
    body: lines.slice(end + 1).join('\n').trim(),
  }
}

/**
 * 解析模式文件文本。
 *
 * 正文（去首尾空白后）非空时成为 `prompt`；正文为空时模式没有 prompt。
 * @param text - 文件全文。
 * @param source - 错误消息里的来源标签（通常是文件路径）。
 * @returns 已规范化的模式。
 */
export function parseMode(text: string, source = 'agent mode'): AgentMode {
  const { header, body } = splitFrontMatter(text, source)
  let parsed: unknown
  try {
    parsed = parseYaml(header)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`${source}: invalid front matter YAML: ${detail}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${source}: front matter must be a YAML mapping`)
  }
  const record = parsed as Record<string, unknown>
  if ('prompt' in record) {
    throw new Error(`${source}: prompt belongs in the body, not in front matter`)
  }
  return normalizeMode(
    {
      ...record,
      ...(body === '' ? {} : { prompt: body }),
    },
    { source },
  )
}
