/**
 * Web 的原始文件上传：把请求体存到 `<cwd>/attachments/`，返回相对路径。
 *
 * 这是 `/api/attach` 的宿主实现，服务旧的 Attach 流程：文件名只取 basename
 * 并净化，重名自动加编号，默认 10 MiB 上限。图片消息走的是
 * `@new-harness/attachment` 的内容寻址引用，与这里不同；两者不要互相替代。
 *
 * @module @new-harness/host-api/attach
 */

import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

/** 一个已保存的附件。 */
export interface SavedAttachment {
  /** 相对工作目录的 POSIX 路径。 */
  readonly path: string
  /** 字节数。 */
  readonly bytes: number
}

/** `saveAttachment()` 的选项。 */
export interface SaveAttachmentOptions {
  /** 大小上限；默认 10 MiB。 */
  readonly maxBytes?: number
}

/** 默认大小上限。 */
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024

/** 文件名里允许的字符。 */
const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

/**
 * 净化文件名。
 * @param raw - 上传时给的名字。
 * @returns 安全的 basename。
 */
export function sanitizeName(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/'))
  const cleaned = base.replace(/[^\w.-]/g, '_').replace(/^\.+/, '')
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..' || !NAME_PATTERN.test(cleaned)) {
    throw new Error(`invalid attachment name "${raw}"`)
  }
  if (cleaned.length > 120) throw new Error(`attachment name "${raw}" is too long`)
  return cleaned
}

/**
 * 找一个不冲突的文件名。
 * @param dir - 附件目录。
 * @param name - 净化后的名字。
 * @returns 实际使用的名字。
 */
async function uniqueName(dir: string, name: string): Promise<string> {
  const extension = extname(name)
  const stem = name.slice(0, name.length - extension.length)
  let candidate = name
  let index = 1
  for (;;) {
    try {
      await stat(join(dir, candidate))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return candidate
      throw error
    }
    candidate = `${stem}-${index}${extension}`
    index += 1
  }
}

/**
 * 保存一个附件。
 * @param cwd - 工作目录。
 * @param name - 上传时的文件名。
 * @param bytes - 内容。
 * @param options - 大小上限。
 * @returns 相对路径与字节数。
 */
export async function saveAttachment(
  cwd: string,
  name: string,
  bytes: Uint8Array,
  options: SaveAttachmentOptions = {},
): Promise<SavedAttachment> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  if (bytes.byteLength > maxBytes) {
    throw new Error(`attachment is ${bytes.byteLength} bytes; limit is ${maxBytes}`)
  }
  const safe = sanitizeName(name)
  const dir = join(cwd, 'attachments')
  await mkdir(dir, { recursive: true })
  const file = await uniqueName(dir, safe)
  await writeFile(join(dir, file), bytes)
  return { path: `attachments/${file}`, bytes: bytes.byteLength }
}

/**
 * 列出附件文件名。
 * @param cwd - 工作目录。
 * @returns 文件名数组，按名字排序。
 */
export async function listAttachments(cwd: string): Promise<readonly string[]> {
  try {
    const entries = await readdir(join(cwd, 'attachments'), { withFileTypes: true })
    return Object.freeze(entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort())
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
}
