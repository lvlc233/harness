/**
 * 读 release 产物：确认它是一份完整的 world，取出 hostd 入口与 schema 身份。
 *
 * supervisor 只读 artifact 的声明与内容身份；它不 import artifact 里的代码，
 * 也不修改 artifact。身份来自内容哈希（packages/release 的口径），不是路径。
 *
 * @module @new-harness/supervisor/release
 */

import { readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readReleaseIdentity, readReleaseManifest } from '../../../packages/release/src/index.ts'
import { SupervisorError } from './state.ts'

/** 一份可启动的 release 引用。 */
export interface ReleaseRef {
  /** 内容 id。 */
  readonly releaseId: string
  /** 发布名，供人读。 */
  readonly name: string
  /** artifact 目录绝对路径。 */
  readonly directory: string
  /** schema 目录的内容哈希。 */
  readonly schema: string
  /** hostd 入口绝对路径。 */
  readonly hostdEntry: string
}

/**
 * 把一个 artifact 目录校验成可启动的 release 引用。
 *
 * 目录缺 release.json、三部分目录缺失、hostd 入口不是文件都明确失败；不会拿
 * 路径或名字当身份。
 * @param directory - artifact 目录。
 * @returns release 引用。
 */
export async function describeRelease(directory: string): Promise<ReleaseRef> {
  const absolute = resolve(directory)
  let identity: Awaited<ReturnType<typeof readReleaseIdentity>>
  try {
    identity = await readReleaseIdentity(absolute)
  } catch (error) {
    throw new SupervisorError(
      'release-invalid',
      `release artifact ${absolute} is invalid: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const hostdEntry = resolve(absolute, identity.manifest.hostd, identity.manifest.hostdEntry)
  const entryInfo = await stat(hostdEntry).catch(() => undefined)
  if (entryInfo === undefined || !entryInfo.isFile()) {
    throw new SupervisorError('release-invalid', `release artifact ${absolute} has no hostd entry at ${hostdEntry}`)
  }
  return Object.freeze({
    releaseId: identity.releaseId,
    name: identity.manifest.name,
    directory: absolute,
    schema: identity.content.schema,
    hostdEntry,
  })
}

/**
 * 读一个 artifact 的壳 dist 目录与入口。
 * @param directory - artifact 目录。
 * @returns 壳 dist 根目录与入口文件（相对 dist 根）。
 */
export async function shellDistOf(directory: string): Promise<{ readonly dir: string; readonly entry: string }> {
  const absolute = resolve(directory)
  const manifest = await readReleaseManifest(absolute).catch((error: unknown) => {
    throw new SupervisorError(
      'release-invalid',
      `release artifact ${absolute} has an unreadable release.json: ${error instanceof Error ? error.message : String(error)}`,
    )
  })
  return { dir: join(absolute, manifest.shell), entry: manifest.entry }
}

/** release 根扫描结果。 */
export interface ReleaseRootScan {
  /** 能解析的 release。 */
  readonly releases: readonly ReleaseRef[]
  /** 解析失败的目录与原因；坏 artifact 不被静默跳过。 */
  readonly errors: readonly { readonly directory: string; readonly message: string }[]
}

/**
 * 扫描 release 根目录下的 artifact。
 *
 * 目录不存在直接失败（配置错了）；子目录解析失败进入 `errors`，由调用方展示，
 * 不当作不存在。
 * @param root - release 根目录。
 * @returns 扫描结果。
 */
export async function scanReleaseRoot(root: string): Promise<ReleaseRootScan> {
  const absolute = resolve(root)
  const info = await stat(absolute).catch(() => undefined)
  if (info === undefined || !info.isDirectory()) {
    throw new SupervisorError('release-root-invalid', `release root ${absolute} is not a directory`)
  }
  const names = await readdir(absolute, { withFileTypes: true })
  const releases: ReleaseRef[] = []
  const errors: { directory: string; message: string }[] = []
  for (const dirent of names) {
    if (!dirent.isDirectory()) continue
    const directory = join(absolute, dirent.name)
    try {
      releases.push(await describeRelease(directory))
    } catch (error) {
      errors.push({ directory, message: error instanceof Error ? error.message : String(error) })
    }
  }
  releases.sort((left, right) => left.releaseId.localeCompare(right.releaseId))
  return { releases: Object.freeze(releases), errors: Object.freeze(errors) }
}
