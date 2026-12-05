/**
 * 插件工件：`name@version` + 清单 + 入口 + 内容哈希。
 *
 * 内容哈希覆盖包目录里的全部常规文件（相对路径与文件字节，按路径排序后依次
 * 喂给 sha256），不含时间戳；同一份源目录在任何机器上都得到同一个哈希。它是
 * 锁文件、升级/降级判断和加载期完整性校验的唯一身份，不是签名。
 *
 * 符号链接一律拒绝：清单的 `entry` 必须留在包内，哈希也不跟随链接，避免同一
 * 工件在不同副本上得到不同内容。
 *
 * @module @new-harness/plugin/artifact
 */

import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readPackageManifest } from './manifest.ts'
import type { PluginManifest } from './manifest.ts'

/** 内容哈希的算法前缀；格式变化时改这个前缀。 */
const HASH_PREFIX = 'plugin-artifact-v1'

/** 一个插件工件的身份。 */
export interface PluginArtifact {
  /** 插件名。 */
  readonly name: string
  /** 插件版本。 */
  readonly version: string
  /** 相对包目录的入口文件。 */
  readonly entry: string
  /** 包目录全部文件的内容哈希，形如 `sha256:<64 位十六进制>`。 */
  readonly contentHash: string
  /** 依赖声明。 */
  readonly dependencies: Readonly<Record<string, string>>
  /** 权限声明。 */
  readonly permissions: PluginManifest['permissions']
  /** 一行描述。 */
  readonly description?: string
}

/** 收集到的一个文件。 */
interface ArtifactFile {
  /** 相对包目录的路径，使用 `/` 分隔。 */
  readonly path: string
  /** 文件字节。 */
  readonly bytes: Buffer
}

/**
 * 递归收集目录里的常规文件，拒绝符号链接与其它特殊项。
 * @param directory - 包目录绝对路径。
 * @param prefix - 当前层的相对路径前缀。
 * @param files - 收集结果。
 */
async function collectFiles(directory: string, prefix: string, files: ArtifactFile[]): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true })
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  for (const entry of entries) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const absolute = join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      throw new Error(`plugin artifact contains a symbolic link: ${path}`)
    }
    if (entry.isDirectory()) {
      await collectFiles(absolute, path, files)
      continue
    }
    if (!entry.isFile()) {
      throw new Error(`plugin artifact contains an unsupported entry: ${path}`)
    }
    files.push({ path, bytes: await readFile(absolute) })
  }
}

/**
 * 计算一个插件包目录的内容哈希。
 *
 * 哈希输入是固定前缀、每个文件的「路径长度 + 路径 + 字节长度 + 字节」；文件按
 * 相对路径排序，所以结果只由内容决定，与操作系统、目录遍历顺序无关。
 * @param directory - 包目录绝对路径。
 * @returns `sha256:<hex>` 形式的内容哈希。
 */
export async function computeContentHash(directory: string): Promise<string> {
  const files: ArtifactFile[] = []
  await collectFiles(directory, '', files)
  const hash = createHash('sha256')
  hash.update(`${HASH_PREFIX}\n`)
  for (const file of files) {
    hash.update(`${file.path.length}:${file.path}\n`)
    hash.update(`${file.bytes.byteLength}:`)
    hash.update(file.bytes)
  }
  return `sha256:${hash.digest('hex')}`
}

/**
 * 读一个安装源目录，校验清单并算出工件身份。
 *
 * 源目录名可以不同于清单 `name`（安装后落到 `<home>/plugins/<name>`）；裸
 * `.mjs` 文件是 legacy dev 模式，不能作为安装源。
 * @param sourceDir - 含 `plugin.json` 的源目录。
 * @returns 冻结的工件身份。
 */
export async function readArtifact(sourceDir: string): Promise<PluginArtifact> {
  let info
  try {
    info = await stat(sourceDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`plugin source "${sourceDir}" does not exist`)
    }
    throw error
  }
  if (!info.isDirectory()) {
    throw new Error(`plugin source "${sourceDir}" is not a directory; legacy .mjs plugins are dev-only and cannot be installed`)
  }
  let raw: unknown
  try {
    raw = JSON.parse((await readFile(join(sourceDir, 'plugin.json'), 'utf8')).replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`cannot install plugin from "${sourceDir}": ${error instanceof Error ? error.message : String(error)}`)
  }
  const name = (raw as { name?: unknown } | null)?.name
  if (typeof name !== 'string') {
    throw new Error(`plugin.json: "name" must be a non-empty string`)
  }
  const manifest = await readPackageManifest(sourceDir, name)
  const contentHash = await computeContentHash(sourceDir)
  return Object.freeze({
    name,
    version: manifest.version,
    entry: manifest.entry,
    contentHash,
    dependencies: manifest.dependencies,
    permissions: manifest.permissions,
    ...(manifest.description === undefined ? {} : { description: manifest.description }),
  })
}

/**
 * 把一个工件身份渲染成 `name@version#hash` 形式，只用于错误信息与展示。
 * @param artifact - 工件身份。
 * @returns 单行身份文本。
 */
export function formatArtifact(artifact: PluginArtifact): string {
  return `${artifact.name}@${artifact.version}#${artifact.contentHash}`
}
