/**
 * 会话/家/应用范围的能力激活记录。
 *
 * 激活不是包本身：包是内容，激活是“某个能力在某个范围、某个目标上正在生效”
 * 的事实。记录只追加历史，不覆盖旧记录；preview 与 active 分离；promote 是唯一
 * 把 preview 变成 active 的动作。
 *
 * 持久化文件是 `<root>/activations.json`，写入走临时文件 + rename；文件缺失视
 * 为空，文件损坏或 schema 不认识直接报错，不静默当成空。
 *
 * @module @new-harness/capability-runtime/activation
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** 激活范围。 */
export type ActivationScope = 'conversation' | 'home' | 'application'

/** 激活状态：preview 不参与 live；active 正在生效；inactive 是历史。 */
export type ActivationStatus = 'preview' | 'active' | 'inactive'

/** 谁发起了这次激活。 */
export type ActivationActor = 'user' | 'agent'

/** 一条激活记录。 */
export interface ActivationRecord {
  /** 激活唯一 id；fork 会产生新 id。 */
  readonly id: string
  /** 能力包 id。 */
  readonly capabilityId: string
  /** 能力包内容哈希；同一个 id 不同哈希是不同内容。 */
  readonly packageHash: string
  /** 生效范围。 */
  readonly scope: ActivationScope
  /** 范围目标：conversation 是 sessionId，home/application 是稳定命名。 */
  readonly target: string
  /** 状态命名空间；同能力、同范围、同目标共享。 */
  readonly stateNamespace: string
  /** 创建时间（毫秒）。 */
  readonly createdAt: number
  /** 发起者。 */
  readonly createdBy: ActivationActor
  /** 当前状态。 */
  readonly status: ActivationStatus
  /** promote 时被替换的 active 记录 id；没有时为 undefined。 */
  readonly previousId?: string
}

/** 创建激活的输入；id/时间/状态/命名空间由 store 生成。 */
export interface ActivationInput {
  /** 能力包 id。 */
  readonly capabilityId: string
  /** 能力包内容哈希。 */
  readonly packageHash: string
  /** 生效范围。 */
  readonly scope: ActivationScope
  /** 范围目标。 */
  readonly target: string
  /** 发起者。 */
  readonly createdBy: ActivationActor
}

/** 列激活的过滤条件；字段缺省表示不过滤。 */
export interface ActivationFilter {
  /** 只列该范围。 */
  readonly scope?: ActivationScope
  /** 只列该目标。 */
  readonly target?: string
  /** 只列该状态。 */
  readonly status?: ActivationStatus
  /** 只列该能力。 */
  readonly capabilityId?: string
}

/** 激活存储选项。 */
export interface ActivationStoreOptions {
  /** 数据根目录；activations.json 写在这里。 */
  readonly root: string
}

/** 持久化文件形状。 */
interface ActivationFile {
  /** 文件格式版本；不认识就报错。 */
  readonly schemaVersion: 1
  /** 全部记录（含历史）。 */
  readonly activations: readonly ActivationRecord[]
}

/** 当前文件格式版本。 */
const SCHEMA_VERSION = 1

/**
 * 把记录复制一份，避免调用方改到 store 内部状态。
 * @param record - 原记录。
 * @returns 副本。
 */
function clone(record: ActivationRecord): ActivationRecord {
  return { ...record }
}

/**
 * 判断值是否是非空字符串。
 * @param value - 待判断值。
 * @returns 是非空字符串时为 true。
 */
function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 校验一条从磁盘读出的记录；坏记录直接报错，不跳过。
 * @param value - 原始记录。
 * @returns 收窄后的记录。
 */
function parseRecord(value: unknown): ActivationRecord {
  if (typeof value !== 'object' || value === null) throw new Error('activation record must be an object')
  const record = value as Record<string, unknown>
  if (!nonEmpty(record.id)) throw new Error('activation record.id must be non-empty')
  if (!nonEmpty(record.capabilityId)) throw new Error('activation record.capabilityId must be non-empty')
  if (!nonEmpty(record.packageHash)) throw new Error('activation record.packageHash must be non-empty')
  if (record.scope !== 'conversation' && record.scope !== 'home' && record.scope !== 'application') {
    throw new Error('activation record.scope is invalid')
  }
  if (!nonEmpty(record.target)) throw new Error('activation record.target must be non-empty')
  if (!nonEmpty(record.stateNamespace)) throw new Error('activation record.stateNamespace must be non-empty')
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) {
    throw new Error('activation record.createdAt must be a finite number')
  }
  if (record.createdBy !== 'user' && record.createdBy !== 'agent') throw new Error('activation record.createdBy is invalid')
  if (record.status !== 'preview' && record.status !== 'active' && record.status !== 'inactive') {
    throw new Error('activation record.status is invalid')
  }
  if (record.previousId !== undefined && !nonEmpty(record.previousId)) {
    throw new Error('activation record.previousId must be non-empty when present')
  }
  return {
    id: record.id,
    capabilityId: record.capabilityId,
    packageHash: record.packageHash,
    scope: record.scope,
    target: record.target,
    stateNamespace: record.stateNamespace,
    createdAt: record.createdAt,
    createdBy: record.createdBy,
    status: record.status,
    ...(record.previousId === undefined ? {} : { previousId: record.previousId }),
  }
}

/**
 * 激活记录存储。
 *
 * 同一实例内的写操作串行；跨进程并发不在本 store 的承诺里，由宿主单写者保证。
 */
export class ActivationStore {
  private readonly file: string
  private readonly loading: Promise<void>
  private records: ActivationRecord[] = []
  private chain: Promise<unknown> = Promise.resolve()

  /**
   * @param options - 数据根目录。
   */
  constructor(options: ActivationStoreOptions) {
    this.file = join(options.root, 'activations.json')
    this.loading = this.load()
  }

  /**
   * 读文件；缺失视为空，坏文件报错。
   */
  private async load(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.records = []
        return
      }
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`activations.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (typeof parsed !== 'object' || parsed === null) throw new Error('activations.json must contain an object')
    const file = parsed as Partial<ActivationFile>
    if (file.schemaVersion !== SCHEMA_VERSION) {
      throw new Error(`activations.json schemaVersion must be ${SCHEMA_VERSION}`)
    }
    if (!Array.isArray(file.activations)) throw new Error('activations.json.activations must be an array')
    this.records = file.activations.map(parseRecord)
  }

  /**
   * 把写操作排到链尾，保证同一实例内不交错。
   * @param task - 写操作。
   * @returns 操作结果。
   */
  private async serialize<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.chain
    const next = previous.then(task, task)
    this.chain = next.catch(() => undefined)
    return await next
  }

  /**
   * 原子写当前记录。
   */
  private async persist(): Promise<void> {
    const file: ActivationFile = { schemaVersion: SCHEMA_VERSION, activations: this.records }
    const temp = `${this.file}.tmp`
    await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, 'utf8')
    await rename(temp, this.file)
  }

  /**
   * 等待初始加载完成；坏文件在这里明确失败。
   * @returns 加载完成。
   */
  async ready(): Promise<void> {
    await this.loading
  }

  /**
   * 先把下一份记录落盘，成功后才提交到内存；写失败保持旧内存状态。
   * @param next - 下一份记录。
   */
  private async commit(next: ActivationRecord[]): Promise<void> {
    const previous = this.records
    this.records = next
    try {
      await this.persist()
    } catch (error) {
      this.records = previous
      throw error
    }
  }

  /**
   * 校验输入范围与目标。
   * @param input - 激活输入。
   */
  private validateInput(input: ActivationInput): void {
    if (!nonEmpty(input.capabilityId)) throw new Error('capabilityId must be non-empty')
    if (!nonEmpty(input.packageHash)) throw new Error('packageHash must be non-empty')
    if (input.scope !== 'conversation' && input.scope !== 'home' && input.scope !== 'application') {
      throw new Error('scope must be conversation, home or application')
    }
    if (!nonEmpty(input.target)) throw new Error('target must be non-empty')
  }

  /**
   * 生成状态命名空间。
   * @param scope - 范围。
   * @param target - 目标。
   * @param capabilityId - 能力 id。
   * @returns 命名空间。
   */
  private namespaceOf(scope: ActivationScope, target: string, capabilityId: string): string {
    return `${capabilityId}@${scope}:${target}`
  }

  /**
   * 找同一能力、同范围、同目标的当前 active 记录。
   * @param scope - 范围。
   * @param target - 目标。
   * @param capabilityId - 能力 id。
   * @returns 记录或 undefined。
   */
  private activeFor(scope: ActivationScope, target: string, capabilityId: string): ActivationRecord | undefined {
    return this.records.find((record) => record.status === 'active'
      && record.scope === scope
      && record.target === target
      && record.capabilityId === capabilityId)
  }

  /**
   * 列出记录；preview 默认也返回，调用方自己按 status 过滤。
   * @param filter - 过滤条件。
   * @returns 记录副本。
   */
  async list(filter: ActivationFilter = {}): Promise<ActivationRecord[]> {
    await this.loading
    return this.records
      .filter((record) => (filter.scope === undefined || record.scope === filter.scope)
        && (filter.target === undefined || record.target === filter.target)
        && (filter.status === undefined || record.status === filter.status)
        && (filter.capabilityId === undefined || record.capabilityId === filter.capabilityId))
      .map(clone)
  }

  /**
   * 按 id 取一条记录。
   * @param id - 记录 id。
   * @returns 记录或 undefined。
   */
  async get(id: string): Promise<ActivationRecord | undefined> {
    await this.loading
    const record = this.records.find((candidate) => candidate.id === id)
    return record === undefined ? undefined : clone(record)
  }

  /**
   * 列全部历史，按创建时间升序。
   * @returns 记录副本。
   */
  async history(): Promise<ActivationRecord[]> {
    await this.loading
    return [...this.records].sort((left, right) => left.createdAt - right.createdAt).map(clone)
  }

  /**
   * 激活一个能力；同一 key 已有 active 时拒绝，替换必须走 preview/promote。
   * @param input - 激活输入。
   * @returns 新记录。
   */
  async activate(input: ActivationInput): Promise<ActivationRecord> {
    return await this.serialize(async () => {
      await this.loading
      this.validateInput(input)
      if (this.activeFor(input.scope, input.target, input.capabilityId) !== undefined) {
        throw new Error(`capability ${input.capabilityId} is already active for ${input.scope}:${input.target}`)
      }
      const record: ActivationRecord = {
        id: randomUUID(),
        capabilityId: input.capabilityId,
        packageHash: input.packageHash,
        scope: input.scope,
        target: input.target,
        stateNamespace: this.namespaceOf(input.scope, input.target, input.capabilityId),
        createdAt: Date.now(),
        createdBy: input.createdBy,
        status: 'active',
      }
      await this.commit([...this.records, record])
      return clone(record)
    })
  }

  /**
   * 生成一条 preview 记录；preview 不参与 live，也不替换现有 active。
   * @param input - 激活输入。
   * @returns 新 preview 记录。
   */
  async preview(input: ActivationInput): Promise<ActivationRecord> {
    return await this.serialize(async () => {
      await this.loading
      this.validateInput(input)
      const duplicate = this.records.find((record) => record.status === 'preview'
        && record.scope === input.scope
        && record.target === input.target
        && record.capabilityId === input.capabilityId)
      if (duplicate !== undefined) {
        throw new Error(`a preview for ${input.capabilityId} already exists on ${input.scope}:${input.target}`)
      }
      const record: ActivationRecord = {
        id: randomUUID(),
        capabilityId: input.capabilityId,
        packageHash: input.packageHash,
        scope: input.scope,
        target: input.target,
        stateNamespace: this.namespaceOf(input.scope, input.target, input.capabilityId),
        createdAt: Date.now(),
        createdBy: input.createdBy,
        status: 'preview',
      }
      const preview: ActivationRecord = {
        ...record,
        stateNamespace: `${input.capabilityId}@preview:${record.id}`,
      }
      await this.commit([...this.records, preview])
      return clone(preview)
    })
  }

  /**
   * 把一个 preview 提升为 active；同 key 的旧 active 转为 inactive，并记 previousId。
   * @param id - preview 记录 id。
   * @returns 提升后的记录。
   */
  async promote(id: string): Promise<ActivationRecord> {
    return await this.serialize(async () => {
      await this.loading
      const index = this.records.findIndex((record) => record.id === id)
      if (index === -1) throw new Error(`activation ${id} not found`)
      const record = this.records[index]!
      if (record.status !== 'preview') throw new Error(`activation ${id} is not a preview`)
      const previous = this.activeFor(record.scope, record.target, record.capabilityId)
      const next = this.records.map((entry) => {
        if (previous !== undefined && entry.id === previous.id) return { ...entry, status: 'inactive' as const }
        if (entry.id === id) {
          return {
            ...entry,
            status: 'active' as const,
            stateNamespace: this.namespaceOf(entry.scope, entry.target, entry.capabilityId),
            ...(previous === undefined ? {} : { previousId: previous.id }),
          }
        }
        return entry
      })
      const promoted = next.find((entry) => entry.id === id)!
      await this.commit(next)
      return clone(promoted)
    })
  }

  /**
   * 停用一条记录；历史保留，记录不删除。
   * @param id - 记录 id。
   * @returns 停用后的记录。
   */
  async remove(id: string): Promise<ActivationRecord> {
    return await this.serialize(async () => {
      await this.loading
      const index = this.records.findIndex((record) => record.id === id)
      if (index === -1) throw new Error(`activation ${id} not found`)
      const record = this.records[index]!
      if (record.status === 'inactive') return clone(record)
      const inactive: ActivationRecord = { ...record, status: 'inactive' }
      const next = this.records.map((entry) => entry.id === id ? inactive : entry)
      await this.commit(next)
      return clone(inactive)
    })
  }

  /**
   * 回滚一次 active activation：当前转 inactive，previous 恢复 active。
   * @param id - 当前 active 记录 id。
   * @returns 恢复后的记录。
   */
  async rollback(id: string): Promise<ActivationRecord> {
    return await this.serialize(async () => {
      await this.loading
      const index = this.records.findIndex((record) => record.id === id)
      if (index === -1) throw new Error(`activation ${id} not found`)
      const current = this.records[index]!
      if (current.status !== 'active') throw new Error(`activation ${id} is not active`)
      if (current.previousId === undefined) throw new Error(`activation ${id} has no previous activation to roll back to`)
      const previousIndex = this.records.findIndex((record) => record.id === current.previousId)
      if (previousIndex === -1) throw new Error(`previous activation ${current.previousId} not found`)
      const previous = this.records[previousIndex]!
      const restored: ActivationRecord = { ...previous, status: 'active' }
      const next = this.records.map((entry) => {
        if (entry.id === id) return { ...entry, status: 'inactive' as const }
        if (entry.id === previous.id) return restored
        return entry
      })
      await this.commit(next)
      return clone(restored)
    })
  }

  /**
   * 把来源会话的 active conversation 激活复制到目标会话；已有同 key 的跳过。
   * @param fromSession - 来源会话 id。
   * @param toSession - 目标会话 id。
   * @returns 新复制的记录。
   */
  async forkConversation(fromSession: string, toSession: string): Promise<ActivationRecord[]> {
    return await this.serialize(async () => {
      await this.loading
      if (!nonEmpty(fromSession) || !nonEmpty(toSession)) throw new Error('forkConversation needs two non-empty session ids')
      if (fromSession === toSession) throw new Error('forkConversation source and target must differ')
      const source = this.records.filter((record) => record.status === 'active'
        && record.scope === 'conversation'
        && record.target === fromSession)
      const created: ActivationRecord[] = []
      for (const record of source) {
        if (this.activeFor('conversation', toSession, record.capabilityId) !== undefined) continue
        const copy: ActivationRecord = {
          id: randomUUID(),
          capabilityId: record.capabilityId,
          packageHash: record.packageHash,
          scope: 'conversation',
          target: toSession,
          stateNamespace: this.namespaceOf('conversation', toSession, record.capabilityId),
          createdAt: Date.now(),
          createdBy: record.createdBy,
          status: 'active',
        }
        created.push(copy)
      }
      if (created.length > 0) await this.commit([...this.records, ...created])
      return created.map(clone)
    })
  }

  /**
   * 会话删除时把它的 conversation 激活全部停用；历史保留。
   * @param sessionId - 会话 id。
   * @returns 被停用的记录。
   */
  async deleteConversation(sessionId: string): Promise<ActivationRecord[]> {
    return await this.serialize(async () => {
      await this.loading
      if (!nonEmpty(sessionId)) throw new Error('deleteConversation needs a non-empty session id')
      const changed: ActivationRecord[] = []
      const next = this.records.map((record) => {
        if (record.scope !== 'conversation' || record.target !== sessionId || record.status === 'inactive') return record
        const inactive: ActivationRecord = { ...record, status: 'inactive' }
        changed.push(inactive)
        return inactive
      })
      if (changed.length > 0) await this.commit(next)
      return changed.map(clone)
    })
  }
}
