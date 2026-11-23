/**
 * 读取工作目录及其祖先目录里的 `AGENTS.md`，供 system prompt 使用。
 *
 * 顺序从最远的祖先到工作目录：越靠近工作目录的说明越晚出现，覆盖前面的
 * 约定。单文件与总大小都有上限，避免把整个仓库的说明塞进上下文。
 *
 * @module @new-harness/agent-instructions
 */

import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

/** 一份被读入的说明文件。 */
export interface InstructionFile {
  /** 绝对路径。 */
  readonly path: string
  /** 文件内容。 */
  readonly content: string
}

/** `loadInstructions()` 的选项。 */
export interface LoadInstructionsOptions {
  /** 单文件读取上限；默认 32 KiB。 */
  readonly maxFileBytes?: number
  /** 总读取上限；默认 64 KiB。 */
  readonly maxTotalBytes?: number
  /** 最多向上找多少层；默认 8。 */
  readonly maxDepth?: number
}

/** 默认单文件上限。 */
const DEFAULT_MAX_FILE_BYTES = 32 * 1024

/** 默认总上限。 */
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024

/** 默认向上层数。 */
const DEFAULT_MAX_DEPTH = 8

/**
 * 从工作目录向上收集候选目录。
 * @param cwd - 工作目录。
 * @param maxDepth - 最多向上几层。
 * @returns 从远到近的目录列表。
 */
function ancestors(cwd: string, maxDepth: number): string[] {
  const dirs: string[] = []
  let current = resolve(cwd)
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    dirs.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return dirs.reverse()
}

/**
 * 读取工作目录及祖先的 `AGENTS.md`。
 * @param cwd - 工作目录。
 * @param options - 大小与深度限制。
 * @returns 从远到近的说明文件。
 */
export async function loadInstructions(
  cwd: string,
  options: LoadInstructionsOptions = {},
): Promise<readonly InstructionFile[]> {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const files: InstructionFile[] = []
  let total = 0
  for (const dir of ancestors(cwd, maxDepth)) {
    const path = join(dir, 'AGENTS.md')
    let content: string
    try {
      content = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > maxFileBytes) continue
    if (total + bytes > maxTotalBytes) break
    total += bytes
    const trimmed = content.trim()
    if (trimmed.length === 0) continue
    files.push({ path, content: trimmed })
  }
  return Object.freeze(files)
}

/**
 * 把说明文件拼成一段 system 材料。
 * @param files - `loadInstructions()` 的结果。
 * @returns 文本；没有文件时为空串。
 */
export function formatInstructions(files: readonly InstructionFile[]): string {
  return files
    .map((file) => `# Instructions from ${file.path}\n\n${file.content}`)
    .join('\n\n')
}
