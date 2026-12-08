/**
 * release 的内容身份。
 *
 * 一个 release 是「整壳 + 数据 schema + 捆绑的第一方能力」的那份内容；身份由三
 * 部分的字节算出来，不从版本号、commit 或用户设置推断。候选目录里的
 * `release.json` 声明哪几个相对目录是这三部分，哈希逐字节算——与插件工件同一个
 * 算法（`@new-harness/plugin` 的 `computeContentHash`：路径长度 + 路径 + 字节
 * 长度 + 字节，路径排序，拒绝符号链接）。
 *
 * settings 不是发布内容，也不进身份：候选目录根上的 `settings.json` 与任何未被
 * `release.json` 声明的目录都不参与哈希，所以用户改设置不会让世界变成另一个
 * release。声明为内容的那几个目录里若出现同名文件，那是壳自己的默认配置，属于
 * 内容，会改变身份。
 *
 * @module @new-harness/release/identity
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { computeContentHash } from '@new-harness/plugin'

/** release 的内容哈希；每项都是 `sha256:<hex>` 形式。 */
export interface ReleaseContent {
  /** hostd（宿主/内核）目录的内容哈希；改宿主必须换 release id。 */
  readonly hostd: string
  /** 整壳目录的内容哈希；壳是发布与回滚的单位。 */
  readonly shell: string
  /** 数据 schema 目录的内容哈希。 */
  readonly schema: string
  /** 捆绑的第一方能力目录集合的内容哈希；没有捆绑能力时是空集合的哈希。 */
  readonly bundle: string
  /** 构建运行时（node/tsx/打包器）的身份；不是用户设置。 */
  readonly buildRuntime: string
}

/** 候选目录的 `release.json` 声明。 */
export interface ReleaseManifest {
  /** 发布名，写进记录供人读；不参与身份。 */
  readonly name: string
  /** hostd 目录，相对候选目录。 */
  readonly hostd: string
  /** hostd 入口文件，相对 hostd 目录。 */
  readonly hostdEntry: string
  /** 整壳目录，相对候选目录。 */
  readonly shell: string
  /** 数据 schema 目录，相对候选目录。 */
  readonly schema: string
  /** 捆绑的第一方能力目录，相对候选目录；按名字排序后参与身份。 */
  readonly bundle: readonly string[]
  /** 壳入口文件，相对整壳目录。 */
  readonly entry: string
  /** 构建运行时声明；node/tsx/打包器版本与哈希。 */
  readonly buildRuntime: {
    readonly node: string
    readonly tsx: string
    readonly hash: string
  }
}

/** 一个候选目录的内容身份。 */
export interface ReleaseIdentity {
  /** 内容 id：三部分哈希的哈希，十六进制，不带前缀。 */
  readonly releaseId: string
  /** 三部分内容哈希。 */
  readonly content: ReleaseContent
  /** 声明原文。 */
  readonly manifest: ReleaseManifest
}

/** 哈希输入的前缀；改算法时改版本号，旧 id 自然对不上。 */
const RELEASE_HASH_PREFIX = 'release:1'
/** 捆绑能力集合哈希输入的前缀。 */
const BUNDLE_HASH_PREFIX = 'bundle:1'
/** 构建运行时哈希输入的前缀。 */
const BUILD_RUNTIME_HASH_PREFIX = 'build-runtime:1'

/**
 * 校验并归一化一个相对路径：只接受 `/` 分隔、不以 `/` 开头、不含 `.` 或 `..`
 * 段。返回去掉尾部 `/` 的路径。
 * @param value - 声明里的路径。
 * @param field - 出错时点名的字段。
 * @returns 归一化后的路径。
 */
function relativePath(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`release.json: "${field}" must be a non-empty string`)
  }
  if (value.includes('\\') || value.startsWith('/')) {
    throw new Error(`release.json: "${field}" must be a / separated relative path, got "${value}"`)
  }
  const segments = value.split('/').filter((segment) => segment !== '' && segment !== '.')
  if (segments.length === 0 || segments.includes('..')) {
    throw new Error(`release.json: "${field}" must stay inside the candidate directory, got "${value}"`)
  }
  return segments.join('/')
}

/**
 * 读并校验候选目录声明。
 * @param directory - 候选目录绝对路径。
 * @returns 冻结的声明。
 */
export async function readReleaseManifest(directory: string): Promise<ReleaseManifest> {
  const file = join(directory, 'release.json')
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`candidate directory ${directory} has no release.json`)
    }
    throw error
  }
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`release.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('release.json must contain an object')
  }
  const record = raw as Record<string, unknown>
  const name = record.name
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error('release.json: "name" must be a non-empty string')
  }
  const bundles = record.bundle
  if (!Array.isArray(bundles)) {
    throw new Error('release.json: "bundle" must be an array of relative directories')
  }
  const runtime = record.buildRuntime
  if (typeof runtime !== 'object' || runtime === null || Array.isArray(runtime)) {
    throw new Error('release.json: "buildRuntime" must be an object')
  }
  const runtimeRecord = runtime as Record<string, unknown>
  for (const field of ['node', 'tsx', 'hash'] as const) {
    if (typeof runtimeRecord[field] !== 'string' || runtimeRecord[field] === '') {
      throw new Error(`release.json: "buildRuntime.${field}" must be a non-empty string`)
    }
  }
  return Object.freeze({
    name,
    hostd: relativePath(record.hostd, 'hostd'),
    hostdEntry: relativePath(record.hostdEntry, 'hostdEntry'),
    shell: relativePath(record.shell, 'shell'),
    schema: relativePath(record.schema, 'schema'),
    bundle: Object.freeze(bundles.map((item) => relativePath(item, 'bundle[]'))),
    entry: relativePath(record.entry, 'entry'),
    buildRuntime: Object.freeze({
      node: runtimeRecord.node as string,
      tsx: runtimeRecord.tsx as string,
      hash: runtimeRecord.hash as string,
    }),
  })
}

/**
 * 由三部分哈希派生 releaseId。
 *
 * 纯函数：同一份 `content` 在任何机器上都得到同一个 id，调用方拿它复核磁盘上的
 * 内容是否仍是当初记录的那份。
 * @param content - 三部分内容哈希。
 * @returns 十六进制 releaseId。
 */
export function hashReleaseContent(content: ReleaseContent): string {
  const canonical = JSON.stringify({
    hostd: content.hostd,
    shell: content.shell,
    schema: content.schema,
    bundle: content.bundle,
    buildRuntime: content.buildRuntime,
  })
  return createHash('sha256').update(`${RELEASE_HASH_PREFIX}\n${canonical}`).digest('hex')
}

/**
 * 算一个候选目录的内容身份。
 *
 * 三部分目录必须存在且是目录；捆绑目录按声明的名字排序后逐个哈希，因此声明顺序
 * 不影响 id。目录缺失、含符号链接或不可读时直接抛出，不猜替代内容。
 * @param directory - 候选目录绝对路径。
 * @returns 内容身份。
 */
export async function readReleaseIdentity(directory: string): Promise<ReleaseIdentity> {
  const manifest = await readReleaseManifest(directory)
  const hostd = await computeContentHash(join(directory, manifest.hostd))
  const shell = await computeContentHash(join(directory, manifest.shell))
  const schema = await computeContentHash(join(directory, manifest.schema))
  const buildRuntime = `sha256:${createHash('sha256')
    .update(`${BUILD_RUNTIME_HASH_PREFIX}\n${JSON.stringify(manifest.buildRuntime)}`)
    .digest('hex')}`
  const bundles: { path: string; hash: string }[] = []
  for (const relative of [...manifest.bundle].sort()) {
    bundles.push({ path: relative, hash: await computeContentHash(join(directory, relative)) })
  }
  const bundle = `sha256:${createHash('sha256')
    .update(`${BUNDLE_HASH_PREFIX}\n${JSON.stringify(bundles)}`)
    .digest('hex')}`
  const content: ReleaseContent = Object.freeze({ hostd, shell, schema, bundle, buildRuntime })
  return Object.freeze({
    releaseId: hashReleaseContent(content),
    content,
    manifest,
  })
}
