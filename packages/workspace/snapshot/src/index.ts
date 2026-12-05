/**
 * 工作区快照与回滚：把工作区里的普通文件按内容寻址存成快照，支持列出、对比与在
 * 审批通过后恢复。
 *
 * 存储完全在文件系统上：`<home>/workspace-snapshots/<id>/` 下是一个 `manifest.json`
 * 加按 sha256 命名的 `blobs/`。进程内不保留索引，因此重开进程后快照仍可读。
 * `restore` 是破坏性动作，必须经 `ctx.approval`：没有审批通道或审批拒绝时一个字节
 * 都不改。快照覆盖普通文件，不跟随符号链接，也不存 git 历史。
 *
 * @module @new-harness/workspace-snapshot
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { ApprovalRequest, ApprovalService } from '@new-harness/approval'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 快照存储目录名（位于 harness home 下）。 */
const STORE_DIR_NAME = 'workspace-snapshots'

/** 单个快照目录里的 manifest 文件名。 */
const MANIFEST_FILE = 'manifest.json'

/** 快照目录里的内容目录名。 */
const BLOBS_DIR = 'blobs'

/** manifest 的格式版本；读到其它版本直接报错。 */
const SCHEMA_VERSION = 1

/** 默认排除的目录名（任意深度）。 */
const DEFAULT_EXCLUDES = ['.git', 'node_modules', '.harness'] as const

/** 单文件默认上限：4 MiB。 */
const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024

/** 快照总字节默认上限：256 MiB。 */
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024

/** `WorkspaceSnapshotService` 与 `mountWorkspaceSnapshotTools()` 的选项。 */
export interface WorkspaceSnapshotOptions {
  /** harness home；快照写在 `<home>/workspace-snapshots/<id>/`。 */
  readonly home: string
  /** 工作区根目录；快照、diff 与 restore 都以它为界。 */
  readonly cwd: string
  /**
   * 额外排除的目录名（任意深度匹配）；默认已排除 `.git`、`node_modules`、`.harness`。
   *
   * 排除语义是目录名而不是相对路径：任何同名目录都会被跳过，快照也不会记录它们。
   */
  readonly excludes?: readonly string[]
  /** 单文件上限（字节）：超过的文件跳过，并在 manifest 的 `skipped` 里标记。默认 4 MiB。 */
  readonly maxFileBytes?: number
  /**
   * 快照总字节上限（字节）：超过时 create 失败并删掉半成品，不留下残缺快照。
   * 默认 256 MiB。
   */
  readonly maxTotalBytes?: number
  /** 显式审批服务；省略时在 restore 时读 `ctx.approval`，仍然没有就失败关闭。 */
  readonly approval?: ApprovalService
}

/** 快照里的一个文件。 */
export interface SnapshotFile {
  /** 相对工作区根目录的 POSIX 路径，例如 `src/index.ts`。 */
  readonly path: string
  /** 内容 sha256（十六进制），也是 blobs 目录里的文件名。 */
  readonly sha256: string
  /** 字节数。 */
  readonly size: number
  /** 文件权限位（POSIX permissions，`stat.mode & 0o777`）。 */
  readonly permissions: number
}

/** 创建快照时跳过的一个条目。 */
export interface SkippedEntry {
  /** 相对工作区根目录的 POSIX 路径。 */
  readonly path: string
  /** 跳过原因：`symlink`（不跟随）、`too-large`（超过单文件上限）、`not-a-file`（非普通文件）。 */
  readonly reason: 'symlink' | 'too-large' | 'not-a-file'
}

/** 一个快照的 manifest；也是跨进程读取的全部依据。 */
export interface SnapshotManifest {
  /** 格式版本；当前只有 1。 */
  readonly schemaVersion: number
  /** 快照 id。 */
  readonly id: string
  /** 用户给的标签；没有时省略。 */
  readonly label?: string
  /** 创建时间（epoch 毫秒）。 */
  readonly createdAt: number
  /** 创建时的工作区根目录（绝对路径）。 */
  readonly root: string
  /** 生效的排除目录名。 */
  readonly excludes: readonly string[]
  /** 生效的上限。 */
  readonly limits: { readonly maxFileBytes: number; readonly maxTotalBytes: number }
  /** 文件清单，按路径排序。 */
  readonly files: readonly SnapshotFile[]
  /** 跳过的条目，按路径排序。 */
  readonly skipped: readonly SkippedEntry[]
  /** 汇总计数。 */
  readonly stats: { readonly fileCount: number; readonly totalBytes: number; readonly skippedCount: number }
}

/** 列表里的一项；不含文件明细。 */
export interface SnapshotInfo {
  /** 快照 id。 */
  readonly id: string
  /** 用户标签；没有时省略。 */
  readonly label?: string
  /** 创建时间（epoch 毫秒）。 */
  readonly createdAt: number
  /** 创建时的工作区根目录。 */
  readonly root: string
  /** 文件数。 */
  readonly fileCount: number
  /** 文件总字节数。 */
  readonly totalBytes: number
  /** 被跳过的条目数。 */
  readonly skippedCount: number
}

/** 快照与当前工作区的差异；路径都按 POSIX 相对路径给出。 */
export interface SnapshotDiff {
  /** 快照 id。 */
  readonly id: string
  /** 工作区根目录。 */
  readonly root: string
  /** 快照之后新增的文件（当前存在、快照里没有）。 */
  readonly added: readonly string[]
  /** 内容变化的文件。 */
  readonly modified: readonly string[]
  /** 快照里有、当前已不存在的文件。 */
  readonly deleted: readonly string[]
  /** 当前遍历被跳过的条目（符号链接、超限、非普通文件）。 */
  readonly skipped: readonly SkippedEntry[]
}

/** restore 的结果。 */
export interface RestoreResult {
  /** 快照 id。 */
  readonly id: string
  /** 内容与快照不同、被覆盖写回的文件。 */
  readonly changed: readonly string[]
  /** 快照里有、当前缺失、被重新创建的文件。 */
  readonly restored: readonly string[]
  /** 内容本来一致、未改动的文件数。 */
  readonly unchanged: number
  /** 快照之后新增、被保留的文件（`deleteExtra: false` 时）。 */
  readonly kept: readonly string[]
  /** 快照之后新增、被删除的文件（`deleteExtra: true` 时）。 */
  readonly deleted: readonly string[]
  /** 非致命问题（例如平台不支持 chmod）；不影响恢复结果。 */
  readonly warnings: readonly string[]
}

/** 投影过程中的文件条目。 */
interface WalkedFile {
  /** 相对路径（POSIX）。 */
  readonly path: string
  /** 绝对路径。 */
  readonly absolute: string
  /** 字节数。 */
  readonly size: number
  /** 权限位。 */
  readonly permissions: number
}

/** 一次工作区遍历的结果。 */
interface WalkResult {
  /** 普通文件，按路径排序。 */
  readonly files: readonly WalkedFile[]
  /** 跳过的条目，按路径排序。 */
  readonly skipped: readonly SkippedEntry[]
}

/**
 * 把错误压成单行文本。
 * @param error - 捕获到的值。
 * @returns 文本。
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 判断路径是否为「同一个目录」；Windows 下大小写不敏感。
 * @param left - 绝对路径。
 * @param right - 绝对路径。
 * @returns 相同则为 true。
 */
function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

/**
 * 把绝对路径相对根目录转成 POSIX 形式。
 * @param root - 工作区根目录。
 * @param absolute - 目标绝对路径。
 * @returns 用 `/` 分隔的相对路径。
 */
function toPosixPath(root: string, absolute: string): string {
  const relativePath = relative(root, absolute)
  return sep === '/' ? relativePath : relativePath.split(sep).join('/')
}

/**
 * 把 manifest 里的 POSIX 相对路径还原成绝对路径。
 * @param root - 工作区根目录。
 * @param path - POSIX 相对路径。
 * @returns 绝对路径。
 */
function absolutePathOf(root: string, path: string): string {
  return join(root, ...path.split('/'))
}

/**
 * 计算内容的 sha256。
 * @param data - 文件内容。
 * @returns 十六进制摘要。
 */
function sha256Of(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * 校验快照 id：只允许字母数字、点、下划线、短横线，且不得以点开头。
 *
 * 模型给的 id 会拼进存储路径，所以这里必须挡住路径穿越。
 * @param id - 快照 id。
 */
function assertSnapshotId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes('..')) {
    throw new Error(`invalid workspace snapshot id: ${JSON.stringify(id)}`)
  }
}

/**
 * 生成一个按时间可排序、带随机后缀的快照 id。
 * @param now - 当前时间（epoch 毫秒）。
 * @returns 形如 `snap-1765000000000-a1b2c3` 的 id。
 */
function newSnapshotId(now: number): string {
  return `snap-${now}-${randomBytes(3).toString('hex')}`
}

/**
 * 原子写：先写同目录临时文件再 rename 覆盖目标，避免留下半个文件。
 * @param path - 目标绝对路径。
 * @param data - 内容。
 */
let tempSequence = 0
async function writeAtomic(path: string, data: Uint8Array | string): Promise<void> {
  tempSequence += 1
  const temp = `${path}.tmp-${process.pid}-${tempSequence}`
  await writeFile(temp, data)
  try {
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * 把 manifest 的统计信息投影成列表项。
 * @param manifest - 已读出的 manifest。
 * @returns 列表项。
 */
function infoOf(manifest: SnapshotManifest): SnapshotInfo {
  return Object.freeze({
    id: manifest.id,
    ...(manifest.label === undefined ? {} : { label: manifest.label }),
    createdAt: manifest.createdAt,
    root: manifest.root,
    fileCount: manifest.stats.fileCount,
    totalBytes: manifest.stats.totalBytes,
    skippedCount: manifest.stats.skippedCount,
  })
}

/**
 * 读取并校验一份 manifest 的基本形状。
 * @param value - `JSON.parse` 的结果。
 * @param file - manifest 路径，只用于错误信息。
 * @returns 校验过的 manifest。
 */
function readManifestShape(value: unknown, file: string): SnapshotManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${file} must be a JSON object`)
  }
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`${file} has unsupported schemaVersion ${JSON.stringify(record.schemaVersion)} (expected ${SCHEMA_VERSION})`)
  }
  if (typeof record.id !== 'string' || typeof record.createdAt !== 'number' || typeof record.root !== 'string') {
    throw new Error(`${file} is missing id/createdAt/root`)
  }
  if (!Array.isArray(record.files) || !Array.isArray(record.skipped)) {
    throw new Error(`${file} is missing files/skipped arrays`)
  }
  const files = record.files.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) throw new Error(`${file}: files[${index}] must be an object`)
    const fileEntry = entry as Record<string, unknown>
    if (
      typeof fileEntry.path !== 'string'
      || typeof fileEntry.sha256 !== 'string'
      || typeof fileEntry.size !== 'number'
      || typeof fileEntry.permissions !== 'number'
    ) {
      throw new Error(`${file}: files[${index}] must have path/sha256/size/permissions`)
    }
    // manifest 是本机数据，但 restore 会按它写文件：路径必须是相对 POSIX 且不含 `..`。
    const path = fileEntry.path
    if (
      path === ''
      || path.startsWith('/')
      || path.includes('\\')
      || path.split('/').some((part) => part === '' || part === '.' || part === '..')
    ) {
      throw new Error(`${file}: files[${index}].path must be a relative POSIX path without "." or ".."`)
    }
    return Object.freeze({
      path,
      sha256: fileEntry.sha256,
      size: fileEntry.size,
      permissions: fileEntry.permissions,
    })
  })
  const skipped = record.skipped.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) throw new Error(`${file}: skipped[${index}] must be an object`)
    const skippedEntry = entry as Record<string, unknown>
    if (typeof skippedEntry.path !== 'string' || typeof skippedEntry.reason !== 'string') {
      throw new Error(`${file}: skipped[${index}] must have path/reason`)
    }
    const reason = skippedEntry.reason
    if (reason !== 'symlink' && reason !== 'too-large' && reason !== 'not-a-file') {
      throw new Error(`${file}: skipped[${index}] has unknown reason ${JSON.stringify(reason)}`)
    }
    return Object.freeze({ path: skippedEntry.path, reason })
  })
  const stats = typeof record.stats === 'object' && record.stats !== null
    ? record.stats as Record<string, unknown>
    : {}
  if (
    typeof stats.fileCount !== 'number'
    || typeof stats.totalBytes !== 'number'
    || typeof stats.skippedCount !== 'number'
  ) {
    throw new Error(`${file} is missing stats.fileCount/totalBytes/skippedCount`)
  }
  const limits = typeof record.limits === 'object' && record.limits !== null
    ? record.limits as Record<string, unknown>
    : {}
  if (typeof limits.maxFileBytes !== 'number' || typeof limits.maxTotalBytes !== 'number') {
    throw new Error(`${file} is missing limits.maxFileBytes/maxTotalBytes`)
  }
  const excludes = Array.isArray(record.excludes)
    ? record.excludes.filter((entry): entry is string => typeof entry === 'string')
    : []
  return Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    id: record.id,
    ...(typeof record.label === 'string' ? { label: record.label } : {}),
    createdAt: record.createdAt,
    root: record.root,
    excludes: Object.freeze(excludes),
    limits: Object.freeze({ maxFileBytes: limits.maxFileBytes, maxTotalBytes: limits.maxTotalBytes }),
    files: Object.freeze(files),
    skipped: Object.freeze(skipped),
    stats: Object.freeze({
      fileCount: stats.fileCount,
      totalBytes: stats.totalBytes,
      skippedCount: stats.skippedCount,
    }),
  })
}

/**
 * 工作区快照服务：`ctx.workspaceSnapshots`。
 *
 * 所有状态都在磁盘上，方法之间不共享内存索引；`create`/`list`/`diff`/`restore`
 * 每次调用都重新读 manifest。`restore` 先问审批再动文件。
 */
export class WorkspaceSnapshotService extends Service {
  private readonly rootPath: string
  private readonly storePath: string
  private readonly excludes: ReadonlySet<string>
  private readonly maxFileBytes: number
  private readonly maxTotalBytes: number
  private readonly approvalOverride: ApprovalService | undefined

  /**
   * @param ctx - 拥有该服务的 context。
   * @param options - home、工作区根、上限与可选的审批服务。
   */
  constructor(ctx: Context, options: WorkspaceSnapshotOptions) {
    super(ctx, 'workspaceSnapshots')
    this.rootPath = resolve(options.cwd)
    this.storePath = join(options.home, STORE_DIR_NAME)
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
    if (!Number.isInteger(this.maxFileBytes) || this.maxFileBytes <= 0) {
      throw new Error('workspace snapshot maxFileBytes must be a positive integer')
    }
    if (!Number.isInteger(this.maxTotalBytes) || this.maxTotalBytes <= 0) {
      throw new Error('workspace snapshot maxTotalBytes must be a positive integer')
    }
    const excludes = new Set<string>(DEFAULT_EXCLUDES)
    for (const name of options.excludes ?? []) {
      if (typeof name !== 'string' || name === '') throw new Error('workspace snapshot excludes must be non-empty strings')
      excludes.add(name)
    }
    this.excludes = excludes
    this.approvalOverride = options.approval
  }

  /** 快照存储根目录（`<home>/workspace-snapshots`）。 */
  get storeDir(): string {
    return this.storePath
  }

  /** 工作区根目录。 */
  get root(): string {
    return this.rootPath
  }

  /**
   * 创建一份快照。
   *
   * 遍历工作区：跳过排除目录、符号链接与非普通文件；超过单文件上限的跳过并记录；
   * 总字节超过上限时删除半成品并抛错。内容先写 blobs，再原子写 manifest——没有
   * manifest 的目录不会被 `list()` 看到。
   * @param label - 可选标签，原样写进 manifest。
   * @returns 新快照的摘要。
   */
  async create(label?: string): Promise<SnapshotInfo> {
    if (label !== undefined && (typeof label !== 'string' || label === '')) {
      throw new Error('workspace snapshot label must be a non-empty string when provided')
    }
    const createdAt = Date.now()
    const id = newSnapshotId(createdAt)
    const snapshotDir = join(this.storePath, id)
    const blobsDir = join(snapshotDir, BLOBS_DIR)
    await mkdir(blobsDir, { recursive: true })
    try {
      const walked = await this.walk()
      const files: SnapshotFile[] = []
      let totalBytes = 0
      for (const file of walked.files) {
        const data = await readFile(file.absolute)
        totalBytes += data.byteLength
        if (totalBytes > this.maxTotalBytes) {
          throw new Error(
            `workspace snapshot exceeds the total size limit (${this.maxTotalBytes} bytes)`,
          )
        }
        const sha256 = sha256Of(data)
        const blobPath = join(blobsDir, sha256)
        try {
          await writeFile(blobPath, data, { flag: 'wx' })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        files.push(Object.freeze({ path: file.path, sha256, size: data.byteLength, permissions: file.permissions }))
      }
      files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
      const manifest: SnapshotManifest = Object.freeze({
        schemaVersion: SCHEMA_VERSION,
        id,
        ...(label === undefined ? {} : { label }),
        createdAt,
        root: this.rootPath,
        excludes: Object.freeze([...this.excludes]),
        limits: Object.freeze({ maxFileBytes: this.maxFileBytes, maxTotalBytes: this.maxTotalBytes }),
        files: Object.freeze(files),
        skipped: Object.freeze([...walked.skipped]),
        stats: Object.freeze({ fileCount: files.length, totalBytes, skippedCount: walked.skipped.length }),
      })
      await writeAtomic(join(snapshotDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)
      return infoOf(manifest)
    } catch (error) {
      // 没有 manifest 的目录不算快照，直接清掉，避免留下半成品。
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  /**
   * 列出存储里的全部快照，按创建时间倒序。
   *
   * 没有 manifest（半成品）或 manifest 坏掉的目录会被跳过；要读具体某个坏掉的
   * 快照时 `read()`/`diff()`/`restore()` 会给出带文件名的错误。
   * @returns 快照摘要。
   */
  async list(): Promise<readonly SnapshotInfo[]> {
    let names: string[]
    try {
      names = (await readdir(this.storePath, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
      throw new Error(`cannot read workspace snapshot store "${this.storePath}": ${messageOf(error)}`)
    }
    const infos: SnapshotInfo[] = []
    for (const name of names) {
      try {
        infos.push(infoOf(await this.read(name)))
      } catch {
        // 半成品或坏 manifest：list 跳过，直读该 id 时才报错。
      }
    }
    infos.sort((left, right) => right.createdAt - left.createdAt || (left.id < right.id ? 1 : -1))
    return Object.freeze(infos)
  }

  /**
   * 读取一份快照的 manifest。
   * @param id - 快照 id。
   * @returns manifest。
   */
  async read(id: string): Promise<SnapshotManifest> {
    assertSnapshotId(id)
    const file = join(this.storePath, id, MANIFEST_FILE)
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`workspace snapshot "${id}" not found in "${this.storePath}"`)
      }
      throw new Error(`cannot read workspace snapshot "${id}": ${messageOf(error)}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`workspace snapshot "${id}" has invalid manifest JSON: ${messageOf(error)}`)
    }
    return readManifestShape(parsed, file)
  }

  /**
   * 对比快照与当前工作区。
   *
   * 对当前文件重新算 sha256，所以结果不依赖 mtime；成本是读取被快照覆盖的文件。
   * 快照之后新增且超出单文件上限的文件不进 `added`（它不是快照能覆盖的内容）。
   * @param id - 快照 id。
   * @returns 差异。
   */
  async diff(id: string): Promise<SnapshotDiff> {
    const manifest = await this.read(id)
    this.assertRoot(manifest)
    return await this.diffManifest(manifest)
  }

  /**
   * 恢复快照。
   *
   * 顺序固定：读 manifest → 校验根目录 → 问审批（没有通道或拒绝就抛错，什么都不改）
   * → 对比 → 冲突/blob 预检（目标现在是目录、或 blob 缺失时，一个文件都不写）
   * → 写回文件 → 按 `deleteExtra` 处理新增文件。写回用临时文件 + rename，权限位
   * 尽量恢复（失败记 warning，不中断）。
   * @param id - 快照 id。
   * @param options - `deleteExtra: true` 才删除快照之后新增的文件（默认保留）。
   * @returns 恢复结果。
   */
  async restore(id: string, options: { readonly deleteExtra?: boolean } = {}): Promise<RestoreResult> {
    const manifest = await this.read(id)
    this.assertRoot(manifest)
    const deleteExtra = options.deleteExtra === true
    await this.authorizeRestore(manifest.id, deleteExtra)
    const diff = await this.diffManifest(manifest)
    // 冲突与 blob 都先全部检查完再动文件：存储损坏或目标异常时不做半截恢复。
    for (const file of manifest.files) {
      const target = absolutePathOf(this.rootPath, file.path)
      const info = await stat(target).catch(() => undefined)
      if (info?.isDirectory() === true) {
        throw new Error(`cannot restore "${file.path}": the current path is a directory`)
      }
      const blob = join(this.storePath, manifest.id, BLOBS_DIR, file.sha256)
      const blobInfo = await stat(blob).catch(() => undefined)
      if (blobInfo?.isFile() !== true) {
        throw new Error(`cannot restore "${file.path}": blob ${file.sha256} is missing from snapshot "${manifest.id}"`)
      }
    }
    const warnings: string[] = []
    for (const file of manifest.files) {
      const target = absolutePathOf(this.rootPath, file.path)
      const data = await readFile(join(this.storePath, manifest.id, BLOBS_DIR, file.sha256))
      await mkdir(dirname(target), { recursive: true })
      await writeAtomic(target, data)
      try {
        await chmod(target, file.permissions)
      } catch (error) {
        warnings.push(`chmod ${file.path}: ${messageOf(error)}`)
      }
    }
    const deleted: string[] = []
    const kept: string[] = []
    if (deleteExtra) {
      for (const path of diff.added) {
        const target = absolutePathOf(this.rootPath, path)
        try {
          await unlink(target)
          deleted.push(path)
        } catch (error) {
          warnings.push(`delete ${path}: ${messageOf(error)}`)
        }
      }
    } else {
      kept.push(...diff.added)
    }
    const unchanged = manifest.files.length - diff.modified.length - diff.deleted.length
    return Object.freeze({
      id: manifest.id,
      changed: diff.modified,
      restored: diff.deleted,
      unchanged,
      kept: Object.freeze(kept),
      deleted: Object.freeze(deleted),
      warnings: Object.freeze(warnings),
    })
  }

  /**
   * 校验快照属于当前工作区。
   * @param manifest - 快照 manifest。
   */
  private assertRoot(manifest: SnapshotManifest): void {
    if (samePath(manifest.root, this.rootPath)) return
    throw new Error(
      `workspace snapshot "${manifest.id}" belongs to "${manifest.root}", not the current workspace "${this.rootPath}"`,
    )
  }

  /**
   * 走审批门；没有审批通道或审批拒绝时抛错，调用方因此不会动文件。
   * @param id - 快照 id。
   * @param deleteExtra - 是否声明了删除新增文件。
   */
  private async authorizeRestore(id: string, deleteExtra: boolean): Promise<void> {
    const approval = this.approvalOverride ?? this.ctx.get('approval')
    if (approval === undefined) {
      throw new Error(
        'workspace snapshot restore requires an approval provider; no approval channel is available (failing closed)',
      )
    }
    const request: ApprovalRequest = {
      // 审批 seam 目前只有 command 一种 kind：把动作写进命令行文本，交给 provider 判定。
      kind: 'command',
      command: `workspace-snapshot restore ${id}${deleteExtra ? ' --delete-extra' : ''}`,
      cwd: this.rootPath,
      tool: 'workspace_snapshot_restore',
    }
    if (!(await approval.decide(request))) {
      throw new Error(`restore of workspace snapshot "${id}" was denied by approval`)
    }
  }

  /**
   * 遍历工作区，按排除器与上限收集普通文件。
   * @returns 普通文件与跳过项。
   */
  private async walk(): Promise<WalkResult> {
    const files: WalkedFile[] = []
    const skipped: SkippedEntry[] = []
    const visit = async (directory: string): Promise<void> => {
      let entries
      try {
        entries = await readdir(directory, { withFileTypes: true })
      } catch (error) {
        throw new Error(`cannot read directory "${directory}": ${messageOf(error)}`)
      }
      entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
      for (const entry of entries) {
        const absolute = join(directory, entry.name)
        const path = toPosixPath(this.rootPath, absolute)
        if (entry.isSymbolicLink()) {
          skipped.push(Object.freeze({ path, reason: 'symlink' }))
          continue
        }
        if (entry.isDirectory()) {
          if (this.excludes.has(entry.name)) continue
          if (samePath(absolute, this.storePath)) continue
          await visit(absolute)
          continue
        }
        if (!entry.isFile()) {
          skipped.push(Object.freeze({ path, reason: 'not-a-file' }))
          continue
        }
        const info = await lstat(absolute)
        // 读目录项与 lstat 之间文件可能被换掉；以 lstat 为准。
        if (!info.isFile()) {
          skipped.push(Object.freeze({ path, reason: 'not-a-file' }))
          continue
        }
        if (info.size > this.maxFileBytes) {
          skipped.push(Object.freeze({ path, reason: 'too-large' }))
          continue
        }
        files.push(Object.freeze({ path, absolute, size: info.size, permissions: info.mode & 0o777 }))
      }
    }
    await visit(this.rootPath)
    files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    skipped.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    return { files: Object.freeze(files), skipped: Object.freeze(skipped) }
  }

  /**
   * 拿已读出的 manifest 与当前工作区做对比。
   * @param manifest - 快照 manifest。
   * @returns 差异。
   */
  private async diffManifest(manifest: SnapshotManifest): Promise<SnapshotDiff> {
    const walked = await this.walk()
    const current = new Map<string, WalkedFile>()
    for (const file of walked.files) current.set(file.path, file)
    const snapshot = new Map<string, SnapshotFile>()
    for (const file of manifest.files) snapshot.set(file.path, file)
    const added: string[] = []
    const modified: string[] = []
    for (const [path, file] of current) {
      const known = snapshot.get(path)
      if (known === undefined) {
        added.push(path)
        continue
      }
      if (sha256Of(await readFile(file.absolute)) !== known.sha256) modified.push(path)
    }
    const deleted: string[] = []
    for (const path of snapshot.keys()) {
      if (!current.has(path)) deleted.push(path)
    }
    added.sort()
    modified.sort()
    deleted.sort()
    return Object.freeze({
      id: manifest.id,
      root: this.rootPath,
      added: Object.freeze(added),
      modified: Object.freeze(modified),
      deleted: Object.freeze(deleted),
      skipped: walked.skipped,
    })
  }
}

declare module 'cordis' {
  interface Context {
    /** 工作区快照服务；由 `mountWorkspaceSnapshotTools()` 或直接构造服务提供。 */
    workspaceSnapshots: WorkspaceSnapshotService
  }
}

/**
 * 把快照摘要渲染成一行。
 * @param info - 快照摘要。
 * @returns 文本。
 */
function formatInfo(info: SnapshotInfo): string {
  const label = info.label === undefined ? '' : `  label=${JSON.stringify(info.label)}`
  return `snapshot ${info.id}  ${new Date(info.createdAt).toISOString()}`
    + `  files=${info.fileCount} bytes=${info.totalBytes} skipped=${info.skippedCount}${label}`
}

/**
 * 把快照列表渲染成多行。
 * @param infos - 快照摘要。
 * @returns 文本；空列表给 `(no snapshots)`。
 */
function formatList(infos: readonly SnapshotInfo[]): string {
  if (infos.length === 0) return '(no snapshots)'
  return infos.map(formatInfo).join('\n')
}

/**
 * 把差异渲染成多行：首行计数，之后 `+`/`~`/`-` 前缀。
 * @param diff - 差异。
 * @returns 文本。
 */
function formatDiff(diff: SnapshotDiff): string {
  const lines = [
    `snapshot ${diff.id}  added=${diff.added.length} modified=${diff.modified.length} deleted=${diff.deleted.length}`,
  ]
  for (const path of diff.added) lines.push(`+ ${path}`)
  for (const path of diff.modified) lines.push(`~ ${path}`)
  for (const path of diff.deleted) lines.push(`- ${path}`)
  if (lines.length === 1) lines.push('(no changes)')
  return lines.join('\n')
}

/**
 * 把恢复结果渲染成多行：首行计数，之后逐项点名改/补/留/删与 warning。
 * @param result - 恢复结果。
 * @returns 文本。
 */
function formatRestore(result: RestoreResult): string {
  const lines = [
    `restore ${result.id}  changed=${result.changed.length} restored=${result.restored.length}`
    + ` unchanged=${result.unchanged} kept=${result.kept.length} deleted=${result.deleted.length}`,
  ]
  for (const path of result.changed) lines.push(`changed: ${path}`)
  for (const path of result.restored) lines.push(`restored: ${path}`)
  for (const path of result.kept) lines.push(`kept: ${path}`)
  for (const path of result.deleted) lines.push(`deleted: ${path}`)
  for (const warning of result.warnings) lines.push(`warning: ${warning}`)
  return lines.join('\n')
}

/**
 * 挂载工作区快照服务与工具。
 *
 * 在 context 上注册 `ctx.workspaceSnapshots` 并声明 `workspace_snapshot_create`、
 * `workspace_snapshot_list`、`workspace_snapshot_diff`、`workspace_snapshot_restore`
 * 四个工具；同一 context 只能挂一次。宿主（bundle/tools）负责在合适的行里接线。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - home、工作区根、上限、排除目录与可选审批服务。
 * @returns 移除工具并随 context 释放服务的 disposer。
 */
export function mountWorkspaceSnapshotTools(
  ctx: Context,
  options: WorkspaceSnapshotOptions,
): () => void {
  const service = new WorkspaceSnapshotService(ctx, options)
  const disposers: Array<() => void> = []
  const createTool: ToolDefinition = {
    name: 'workspace_snapshot_create',
    description: 'Snapshot the workspace files into <home>/workspace-snapshots and return its id. Skips .git, node_modules, .harness, symlinks and files over the size limit.',
    parameters: {
      type: 'object',
      properties: { label: { type: 'string' } },
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      let label: string | undefined
      if (value.label !== undefined) {
        if (typeof value.label !== 'string') throw new Error('"label" must be a string')
        label = value.label
      }
      return { content: formatInfo(await service.create(label)) }
    },
  }
  const listTool: ToolDefinition = {
    name: 'workspace_snapshot_list',
    description: 'List workspace snapshots, newest first.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      return { content: formatList(await service.list()) }
    },
  }
  const diffTool: ToolDefinition = {
    name: 'workspace_snapshot_diff',
    description: 'Compare a workspace snapshot with the current files: + added, ~ modified, - deleted.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.id !== 'string') throw new Error('"id" must be a string')
      return { content: formatDiff(await service.diff(value.id)) }
    },
  }
  const restoreTool: ToolDefinition = {
    name: 'workspace_snapshot_restore',
    description: 'Restore files from a workspace snapshot. Requires approval; new files are kept unless deleteExtra is true (deleting them needs the same approval). Never replays tool side effects.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' }, deleteExtra: { type: 'boolean' } },
      required: ['id'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.id !== 'string') throw new Error('"id" must be a string')
      if (value.deleteExtra !== undefined && typeof value.deleteExtra !== 'boolean') {
        throw new Error('"deleteExtra" must be a boolean')
      }
      const result = await service.restore(value.id, value.deleteExtra === true ? { deleteExtra: true } : {})
      return { content: formatRestore(result) }
    },
  }
  for (const tool of [createTool, listTool, diffTool, restoreTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
