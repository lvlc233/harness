/**
 * 系统级 release 存储：候选产物按内容寻址落盘，健康检查通过后原子切换当前指针。
 *
 * 只做 release 的持久化与切换，不启动宿主进程；宿主 supervisor 负责用
 * `current()` 返回的 artifactDir 启动新进程。数据快照不在本文件承诺。
 *
 * @module @new-harness/atelier-host/release
 */

import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'

/** release 状态。 */
export type ReleaseStatus = 'staged' | 'active' | 'inactive' | 'failed'

/** 一条 release 记录。 */
export interface ReleaseRecord {
  /** 内容寻址 id：产物内容 + schema 的 sha256。 */
  readonly id: string
  /** 创建时间。 */
  readonly createdAt: number
  /** 候选产物目录（绝对路径）。 */
  readonly artifactDir: string
  /** 产物内容哈希。 */
  readonly contentHash: string
  /** 数据 schema 版本；切换时必须与运行中的数据兼容。 */
  readonly schemaVersion: number
  /** 当前状态。 */
  readonly status: ReleaseStatus
  /** 被这次切换替换掉的 active release id。 */
  readonly previousId?: string
}

/** release 存储选项。 */
export interface ReleaseStoreOptions {
  /** 数据根目录；记录写 `<root>/releases.json`，产物写 `<root>/releases/<id>/`。 */
  readonly root: string
}

/** 持久化文件。 */
interface ReleaseFile {
  /** 文件格式版本。 */
  readonly schemaVersion: 1
  /** 记录列表。 */
  readonly releases: readonly ReleaseRecord[]
  /** 当前 active release id；没有时 null。 */
  readonly current: string | null
}

/** 当前文件格式版本。 */
const FILE_SCHEMA = 1

/**
 * 递归列出目录里的文件；路径用 `/` 归一，排序稳定。
 * @param dir - 目录。
 * @param base - 递归基准。
 * @returns 相对路径列表。
 */
async function filesUnder(dir: string, base = dir): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...await filesUnder(full, base))
    else if (entry.isFile()) files.push(relative(base, full).split('\\').join('/'))
  }
  return files.sort()
}

/**
 * 计算一份产物的内容哈希：按路径排序后依次哈希路径与字节。
 * @param dir - 产物目录。
 * @returns sha256。
 */
export async function hashDirectory(dir: string): Promise<string> {
  const hasher = createHash('sha256')
  for (const file of await filesUnder(dir)) {
    hasher.update(file)
    hasher.update(await readFile(join(dir, file)))
  }
  return hasher.digest('hex')
}

/**
 * 复制目录；不跟随符号链接。
 * @param source - 源。
 * @param target - 目标。
 */
async function copyDirectory(source: string, target: string): Promise<void> {
  await cp(source, target, { recursive: true, dereference: false, force: true })
}

/**
 * 校验一条从磁盘读出的记录。
 * @param value - 原始值。
 * @returns 记录。
 */
function parseRecord(value: unknown): ReleaseRecord {
  if (typeof value !== 'object' || value === null) throw new Error('release record must be an object')
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || record.id === '') throw new Error('release record.id must be non-empty')
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) throw new Error('release record.createdAt is invalid')
  if (typeof record.artifactDir !== 'string' || record.artifactDir === '') throw new Error('release record.artifactDir must be non-empty')
  if (typeof record.contentHash !== 'string' || record.contentHash === '') throw new Error('release record.contentHash must be non-empty')
  if (typeof record.schemaVersion !== 'number' || !Number.isInteger(record.schemaVersion)) throw new Error('release record.schemaVersion must be an integer')
  if (record.status !== 'staged' && record.status !== 'active' && record.status !== 'inactive' && record.status !== 'failed') {
    throw new Error('release record.status is invalid')
  }
  if (record.previousId !== undefined && (typeof record.previousId !== 'string' || record.previousId === '')) {
    throw new Error('release record.previousId must be non-empty when present')
  }
  return {
    id: record.id,
    createdAt: record.createdAt,
    artifactDir: record.artifactDir,
    contentHash: record.contentHash,
    schemaVersion: record.schemaVersion,
    status: record.status,
    ...(record.previousId === undefined ? {} : { previousId: record.previousId }),
  }
}

/**
 * 系统级 release 存储。
 */
export class ReleaseStore {
  private readonly root: string
  private readonly file: string
  private readonly loading: Promise<void>
  private records: ReleaseRecord[] = []
  private currentId: string | null = null
  private chain: Promise<unknown> = Promise.resolve()

  /**
   * @param options - 数据根目录。
   */
  constructor(options: ReleaseStoreOptions) {
    this.root = options.root
    this.file = join(options.root, 'releases.json')
    this.loading = this.load()
  }

  /**
   * 等待初始加载；坏文件明确失败。
   * @returns 加载完成。
   */
  async ready(): Promise<void> {
    await this.loading
  }

  /**
   * 读文件；缺失视为空。
   */
  private async load(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`releases.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (typeof parsed !== 'object' || parsed === null) throw new Error('releases.json must contain an object')
    const file = parsed as Partial<ReleaseFile>
    if (file.schemaVersion !== FILE_SCHEMA) throw new Error(`releases.json schemaVersion must be ${FILE_SCHEMA}`)
    if (!Array.isArray(file.releases)) throw new Error('releases.json.releases must be an array')
    if (file.current !== null && typeof file.current !== 'string') throw new Error('releases.json.current must be a string or null')
    this.records = file.releases.map(parseRecord)
    this.currentId = file.current
  }

  /**
   * 串行化写操作。
   * @param task - 写任务。
   * @returns 结果。
   */
  private async serialize<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.chain
    const next = previous.then(task, task)
    this.chain = next.catch(() => undefined)
    return await next
  }

  /**
   * 提交下一份记录；写失败保持旧内存。
   * @param records - 下一份记录。
   * @param current - 下一份 current。
   */
  private async commit(records: ReleaseRecord[], current: string | null): Promise<void> {
    const previousRecords = this.records
    const previousCurrent = this.currentId
    this.records = records
    this.currentId = current
    try {
      const file: ReleaseFile = { schemaVersion: FILE_SCHEMA, releases: records, current }
      const temp = `${this.file}.tmp`
      await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, 'utf8')
      await rename(temp, this.file)
    } catch (error) {
      this.records = previousRecords
      this.currentId = previousCurrent
      throw error
    }
  }

  /**
   * 列出 release 记录。
   * @returns 记录副本。
   */
  async list(): Promise<ReleaseRecord[]> {
    await this.loading
    return this.records.map((record) => ({ ...record }))
  }

  /**
   * 当前 active release；没有时 undefined。
   * @returns 记录副本。
   */
  async current(): Promise<ReleaseRecord | undefined> {
    await this.loading
    if (this.currentId === null) return undefined
    const record = this.records.find((entry) => entry.id === this.currentId)
    return record === undefined ? undefined : { ...record }
  }

  /**
   * 把一份产物复制成候选 release；id 来自内容 + schema。
   * @param sourceDir - 源产物目录。
   * @param schemaVersion - 数据 schema 版本。
   * @returns 候选记录。
   */
  async stage(sourceDir: string, schemaVersion: number): Promise<ReleaseRecord> {
    return await this.serialize(async () => {
      await this.loading
      if (!Number.isInteger(schemaVersion) || schemaVersion < 0) throw new Error('schemaVersion must be a non-negative integer')
      const contentHash = await hashDirectory(sourceDir)
      const id = createHash('sha256').update(`${contentHash}:${schemaVersion}`).digest('hex')
      const existing = this.records.find((record) => record.id === id)
      if (existing !== undefined) return { ...existing }
      const artifactDir = join(this.root, 'releases', id)
      await rm(artifactDir, { recursive: true, force: true })
      await mkdir(dirname(artifactDir), { recursive: true })
      await copyDirectory(sourceDir, artifactDir)
      const record: ReleaseRecord = {
        id,
        createdAt: Date.now(),
        artifactDir,
        contentHash,
        schemaVersion,
        status: 'staged',
      }
      await this.commit([...this.records, record], this.currentId)
      return { ...record }
    })
  }

  /**
   * 激活一个 staged release：先跑健康检查，再原子写 current。
   * @param id - release id。
   * @param health - 健康检查；抛错即失败，current 不动。
   * @returns 激活后的记录。
   */
  async activate(id: string, health: (artifactDir: string) => Promise<void>): Promise<ReleaseRecord> {
    return await this.serialize(async () => {
      await this.loading
      const target = this.records.find((record) => record.id === id)
      if (target === undefined) throw new Error(`release ${id} not found`)
      if (target.status === 'failed') throw new Error(`release ${id} is failed and cannot be activated`)
      const currentRecord = this.records.find((record) => record.id === this.currentId)
      if (currentRecord !== undefined && currentRecord.schemaVersion !== target.schemaVersion) {
        throw new Error(`release ${id} changes data schema ${currentRecord.schemaVersion} -> ${target.schemaVersion}; a data snapshot is required`)
      }
      await health(target.artifactDir)
      const previous = this.currentId
      const next = this.records.map((record) => {
        if (record.id === id) {
          return {
            ...record,
            status: 'active' as const,
            ...(previous === null || previous === id ? {} : { previousId: previous }),
          }
        }
        if (record.id === previous) return { ...record, status: 'inactive' as const }
        return record
      })
      const activated = next.find((record) => record.id === id)!
      await this.commit(next, id)
      return { ...activated }
    })
  }

  /**
   * 回滚到上一个 active release；没有上一个时抛错，current 不动。
   * @returns 恢复后的记录。
   */
  async rollback(): Promise<ReleaseRecord> {
    return await this.serialize(async () => {
      await this.loading
      const current = this.records.find((record) => record.id === this.currentId)
      if (current === undefined || current.previousId === undefined) {
        throw new Error('no previous release to roll back to')
      }
      const previous = this.records.find((record) => record.id === current.previousId)
      if (previous === undefined) throw new Error(`previous release ${current.previousId} not found`)
      const next = this.records.map((record) => {
        if (record.id === previous.id) return { ...record, status: 'active' as const, previousId: undefined }
        if (record.id === current.id) return { ...record, status: 'inactive' as const }
        return record
      })
      const restored = next.find((record) => record.id === previous.id)!
      await this.commit(next, previous.id)
      return { ...restored }
    })
  }
}
