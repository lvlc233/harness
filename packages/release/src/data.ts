/**
 * 数据快照与恢复。
 *
 * schema 变更后回滚必须带数据：指针切回旧 release 时，旧代码读不了新 schema 写下
 * 的文件，所以切换前先把旧世界的数据复制成一份内容寻址的目录快照，回滚时先校验
 * 每个文件的哈希，全部对得上才整体换回。
 *
 * 快照范围由构造时的 `include` 显式声明（相对数据根）。settings 永远不在范围内，
 * 也不允许声明进来：用户设置不随 release 回滚。快照目录本身不得落在被包含的
 * 路径里，否则复制会把自己套进去。
 *
 * 快照是普通文件复制，不是增量存储：同一份数据快照两次得到同一个 id，第二次是
 * 无操作。恢复是覆盖式的——被声明的路径会被快照内容整体替换，未声明的文件
 * （例如 settings.json）保持原样。
 *
 * @module @new-harness/release/data
 */

import { createHash } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { writeFileAtomic } from '@new-harness/atomic-write'

/** 快照清单里的一个文件。 */
export interface DataSnapshotFile {
  /** 相对数据根的路径，使用 `/` 分隔。 */
  readonly path: string
  /** 文件字节的 sha256，`sha256:<hex>` 形式。 */
  readonly hash: string
  /** 字节数。 */
  readonly bytes: number
}

/** 一份数据快照。 */
export interface DataSnapshot {
  /** 快照 id：由释放 id、schema 哈希、范围和逐文件哈希派生。 */
  readonly id: string
  /** 这份数据属于哪个 release；用于审计，不参与恢复。 */
  readonly releaseId: string
  /** 数据当时的 schema 哈希；恢复时与目标 release 的 schema 对照。 */
  readonly schemaHash: string
  /** 快照时间（毫秒）。 */
  readonly at: number
  /** 文件总字节数。 */
  readonly bytes: number
  /** 快照覆盖的相对路径。 */
  readonly include: readonly string[]
  /** 逐文件哈希，按路径排序。 */
  readonly files: readonly DataSnapshotFile[]
}

/** 制作一份快照的输入。 */
export interface SnapshotRequest {
  /** 这份数据属于哪个 release。 */
  readonly releaseId: string
  /** 数据当时的 schema 哈希。 */
  readonly schemaHash: string
}

/** 数据面：宿主注入的数据快照实现。 */
export interface DataPlane {
  /** 复制一份当前数据，返回内容寻址的快照。 */
  snapshot(request: SnapshotRequest): Promise<DataSnapshot>
  /** 校验并恢复一份快照；校验失败时不动数据。 */
  restore(id: string): Promise<DataSnapshot>
  /** 读一份已存在的快照；不存在时返回 undefined。 */
  read(id: string): Promise<DataSnapshot | undefined>
}

/** 数据面的拒绝分类。 */
export type DataPlaneErrorCode =
  | 'invalid-include'
  | 'settings-in-snapshot'
  | 'data-source-missing'
  | 'unsupported-entry'
  | 'snapshot-missing'
  | 'snapshot-corrupt'

/** 数据面自己的拒绝；调用方只看 code。 */
export class DataPlaneError extends Error {
  /** 拒绝分类。 */
  readonly code: DataPlaneErrorCode

  /**
   * @param code - 拒绝分类。
   * @param message - 给人读的说明。
   */
  constructor(code: DataPlaneErrorCode, message: string) {
    super(message)
    this.name = 'DataPlaneError'
    this.code = code
  }
}

/** 目录快照数据面的选项。 */
export interface FileDataPlaneOptions {
  /** 数据根目录；会话、能力 state、workspace 都在它下面。 */
  readonly dataRoot: string
  /** 快照存放目录；不得落在被包含的数据路径里。 */
  readonly snapshotRoot: string
  /** 快照覆盖的相对路径；不得含 settings。 */
  readonly include: readonly string[]
  /** 时钟；缺省 Date.now。 */
  readonly now?: () => number
}

/** 快照清单文件的形状。 */
interface SnapshotManifest {
  readonly schemaVersion: number
  readonly snapshot: DataSnapshot
}

/** 清单文件版本。 */
const SNAPSHOT_SCHEMA_VERSION = 1

/**
 * 归一化并校验范围声明。
 * @param include - 声明的相对路径。
 * @param dataRoot - 数据根，用于检查快照目录不落在范围内。
 * @param snapshotRoot - 快照目录。
 * @returns 归一化并排序的范围。
 */
function normalizeInclude(include: readonly string[], dataRoot: string, snapshotRoot: string): readonly string[] {
  const normalized: string[] = []
  for (const entry of include) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new DataPlaneError('invalid-include', 'include entries must be non-empty strings')
    }
    if (entry.includes('\\') || entry.startsWith('/') || /^[A-Za-z]:/.test(entry)) {
      throw new DataPlaneError('invalid-include', `include entry "${entry}" must be a / separated relative path`)
    }
    const segments = entry.split('/').filter((segment) => segment !== '' && segment !== '.')
    if (segments.length === 0 || segments.includes('..')) {
      throw new DataPlaneError('invalid-include', `include entry "${entry}" must stay inside the data root`)
    }
    if (segments.includes('settings') || segments[segments.length - 1] === 'settings.json') {
      throw new DataPlaneError(
        'settings-in-snapshot',
        `include entry "${entry}" is settings; settings are not release identity and never roll back`,
      )
    }
    normalized.push(segments.join('/'))
  }
  const sorted = [...new Set(normalized)].sort()
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1]
    const current = sorted[index]
    if (previous !== undefined && current !== undefined && current.startsWith(`${previous}/`)) {
      throw new DataPlaneError('invalid-include', `include entry "${current}" is nested inside "${previous}"`)
    }
  }
  const snapshots = resolve(snapshotRoot)
  for (const relative of sorted) {
    const absolute = resolve(dataRoot, relative)
    if (snapshots === absolute || snapshots.startsWith(`${absolute}/`) || snapshots.startsWith(`${absolute}\\`)) {
      throw new DataPlaneError('invalid-include', `snapshot root ${snapshotRoot} is inside included path "${relative}"`)
    }
  }
  return Object.freeze(sorted)
}

/**
 * 递归收集一个路径下的常规文件并算出逐文件哈希；拒绝符号链接。
 * @param root - 数据根。
 * @param relative - 当前相对路径，使用 `/` 分隔。
 * @param files - 收集结果。
 */
async function collectFiles(root: string, relative: string, files: DataSnapshotFile[]): Promise<void> {
  const entries = await readdir(join(root, relative), { withFileTypes: true })
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  for (const entry of entries) {
    const path = `${relative}/${entry.name}`
    if (entry.isSymbolicLink()) {
      throw new DataPlaneError('unsupported-entry', `data snapshot cannot follow a symbolic link: ${path}`)
    }
    if (entry.isDirectory()) {
      await collectFiles(root, path, files)
      continue
    }
    if (!entry.isFile()) {
      throw new DataPlaneError('unsupported-entry', `data snapshot cannot copy a special entry: ${path}`)
    }
    const bytes = await readFile(join(root, path))
    files.push({ path, hash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, bytes: bytes.byteLength })
  }
}

/**
 * 读一份快照清单；文件不存在时返回 undefined，形状不对时报错。
 * @param snapshotRoot - 快照根。
 * @param id - 快照 id。
 * @returns 清单里的快照；不存在时为 undefined。
 */
async function readManifest(snapshotRoot: string, id: string): Promise<DataSnapshot | undefined> {
  if (!/^[0-9a-f]{64}$/.test(id)) {
    throw new DataPlaneError('snapshot-corrupt', `snapshot id must be 64 hex characters, got "${id}"`)
  }
  let text: string
  try {
    text = await readFile(join(snapshotRoot, id, 'snapshot.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new DataPlaneError(
      'snapshot-corrupt',
      `snapshot ${id} manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new DataPlaneError('snapshot-corrupt', `snapshot ${id} manifest must contain an object`)
  }
  const file = parsed as Partial<SnapshotManifest>
  if (file.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    throw new DataPlaneError('snapshot-corrupt', `snapshot ${id} manifest schemaVersion must be ${SNAPSHOT_SCHEMA_VERSION}`)
  }
  const snapshot = file.snapshot
  if (snapshot === undefined || snapshot.id !== id || !Array.isArray(snapshot.include) || !Array.isArray(snapshot.files)) {
    throw new DataPlaneError('snapshot-corrupt', `snapshot ${id} manifest does not describe snapshot ${id}`)
  }
  return snapshot
}

/**
 * 创建一个目录快照数据面。
 * @param options - 数据根、快照根、覆盖范围与时钟。
 * @returns 数据面。
 */
export function createFileDataPlane(options: FileDataPlaneOptions): DataPlane {
  const dataRoot = resolve(options.dataRoot)
  const snapshotRoot = resolve(options.snapshotRoot)
  const include = normalizeInclude(options.include, dataRoot, snapshotRoot)
  const now = options.now ?? Date.now
  if (include.length === 0) {
    throw new DataPlaneError('invalid-include', 'a data plane needs at least one included path')
  }

  /**
   * 复制快照里的一个文件。
   * @param id - 快照 id。
   * @param file - 清单条目。
   */
  const copyIntoSnapshot = async (id: string, file: DataSnapshotFile): Promise<void> => {
    const target = join(snapshotRoot, id, 'files', file.path)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(join(dataRoot, file.path), target)
  }

  return {
    snapshot: async (request) => {
      if (typeof request.releaseId !== 'string' || request.releaseId === '') {
        throw new DataPlaneError('snapshot-corrupt', 'snapshot needs the releaseId it belongs to')
      }
      if (typeof request.schemaHash !== 'string' || request.schemaHash === '') {
        throw new DataPlaneError('snapshot-corrupt', 'snapshot needs the schema hash of the data it copies')
      }
      const files: DataSnapshotFile[] = []
      for (const relative of include) {
        const info = await stat(join(dataRoot, relative)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') {
            throw new DataPlaneError('data-source-missing', `declared data path "${relative}" does not exist under ${dataRoot}`)
          }
          throw error
        })
        if (!info.isDirectory()) {
          throw new DataPlaneError('data-source-missing', `declared data path "${relative}" is not a directory`)
        }
        await collectFiles(dataRoot, relative, files)
      }
      files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
      const bytes = files.reduce((total, file) => total + file.bytes, 0)
      const canonical = JSON.stringify({
        releaseId: request.releaseId,
        schemaHash: request.schemaHash,
        include,
        files,
      })
      const id = createHash('sha256').update(`snapshot:1\n${canonical}`).digest('hex')
      const existing = await readManifest(snapshotRoot, id)
      if (existing !== undefined) return existing
      for (const file of files) await copyIntoSnapshot(id, file)
      const snapshot: DataSnapshot = Object.freeze({
        id,
        releaseId: request.releaseId,
        schemaHash: request.schemaHash,
        at: now(),
        bytes,
        include,
        files: Object.freeze(files.map((file) => Object.freeze(file))),
      })
      const manifest: SnapshotManifest = { schemaVersion: SNAPSHOT_SCHEMA_VERSION, snapshot }
      await writeFileAtomic(join(snapshotRoot, id, 'snapshot.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
        permissions: 0o600,
      })
      return snapshot
    },
    restore: async (id) => {
      const snapshot = await readManifest(snapshotRoot, id)
      if (snapshot === undefined) {
        throw new DataPlaneError('snapshot-missing', `snapshot ${id} does not exist under ${snapshotRoot}`)
      }
      // 先校验每个文件的字节，全部对得上才动数据；半个快照不能覆盖任何东西。
      for (const file of snapshot.files) {
        let bytes: Buffer
        try {
          bytes = await readFile(join(snapshotRoot, id, 'files', file.path))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new DataPlaneError('snapshot-corrupt', `snapshot ${id} is missing file "${file.path}"`)
          }
          throw error
        }
        const hash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
        if (hash !== file.hash) {
          throw new DataPlaneError('snapshot-corrupt', `snapshot ${id} file "${file.path}" does not match its recorded hash`)
        }
      }
      // 清单里的范围也要过一遍校验：手工改过的清单不能变成任意路径的删除指令。
      const scope = normalizeInclude(snapshot.include, dataRoot, snapshotRoot)
      for (const relative of scope) {
        await rm(join(dataRoot, relative), { recursive: true, force: true })
        await mkdir(join(dataRoot, relative), { recursive: true })
        for (const file of snapshot.files) {
          if (file.path !== relative && !file.path.startsWith(`${relative}/`)) continue
          const target = join(dataRoot, file.path)
          await mkdir(dirname(target), { recursive: true })
          await copyFile(join(snapshotRoot, id, 'files', file.path), target)
        }
      }
      return snapshot
    },
    read: async (id) => await readManifest(snapshotRoot, id),
  }
}
