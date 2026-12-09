/**
 * supervisor 的状态与错误词汇：world 指针（artifact + home 整对）、候选、journal。
 *
 * `state.json` 是 supervisor 独占的：current/previous 各是一份 world（release
 * artifact 目录 + 它自己的 home 目录 + home 身份），candidate 是正在准备的候选
 * world。hostd 与壳都不写这个文件。
 *
 * @module @new-harness/supervisor/state
 */

import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@new-harness/atomic-write'
import type { ReleaseRef } from './release.ts'

/** supervisor 的明确错误分类。 */
export type SupervisorErrorCode =
  | 'supervisor-locked'
  | 'state-missing'
  | 'state-exists'
  | 'state-invalid'
  | 'release-invalid'
  | 'release-root-invalid'
  | 'home-missing'
  | 'no-current'
  | 'no-previous'
  | 'no-candidate'
  | 'candidate-exists'
  | 'candidate-not-ready'
  | 'candidate-incomplete'
  | 'candidate-unhealthy'
  | 'candidate-identity-changed'
  | 'shell-candidate-invalid'
  | 'self-modify-failed'
  | 'self-modify-timeout'
  | 'self-modify-no-change'
  | 'self-modify-mixed-change'
  | 'self-modify-unsupported-change'
  | 'schema-mismatch'
  | 'home-busy'
  | 'freeze-failed'
  | 'copy-failed'
  | 'boot-timeout'
  | 'boot-failed'
  | 'confirmation-required'
  | 'keep-not-implemented'
  | 'shutting-down'
  | 'invalid-request'

/** supervisor 的明确错误；调用方只看 code 决定行为。 */
export class SupervisorError extends Error {
  /** 错误分类。 */
  readonly code: SupervisorErrorCode

  /**
   * @param code - 错误分类。
   * @param message - 给人读的说明。
   */
  constructor(code: SupervisorErrorCode, message: string) {
    super(message)
    this.name = 'SupervisorError'
    this.code = code
  }
}

/** 状态文件格式；旧格式直接报错，不迁移。 */
export const SUPERVISOR_STATE_FORMAT = 'harness.supervisor/2'

/** 一个 world：release 内容 + 它拥有的 home。 */
export interface WorldRef extends ReleaseRef {
  /** 这个 world 的 home 目录绝对路径（数据随 world 切换）。 */
  readonly home: string
  /** home 快照身份；不是路径别名。 */
  readonly homeId: string
}

/** 一个候选：world（A，带自己的 home）或 shell（B，home 不变）。 */
export interface CandidateRef {
  /** 候选 id。 */
  readonly id: string
  /** 候选种类。 */
  readonly kind: 'world' | 'shell'
  /** 候选的 release artifact。 */
  readonly release: ReleaseRef
  /** 候选 home 目录绝对路径。 */
  readonly home: string
  /** 候选 home 身份。 */
  readonly homeId: string
  /** 候选 hostd 的健康检查地址。 */
  readonly url: string
  /** 候选 hostd 的端口。 */
  readonly port: number
  /** 候选壳的预览地址（preview-shell）。 */
  readonly previewUrl: string
  /** 创建时间（毫秒）。 */
  readonly createdAt: number
}

/** 一条 journal 事实。 */
export interface JournalEntry {
  /** 发生时间（毫秒）。 */
  readonly at: number
  /**
   * 动作。
   *
   * `discard` 只出现在旧 journal 里：候选现在是重启恢复，不再被丢弃；
   * `candidate-resume` / `candidate-recovery-failed` 记录恢复的两种结局。
   */
  readonly action: 'bootstrap' | 'boot' | 'fallback' | 'rollback' | 'hostd-exit' | 'candidate' | 'cancel' | 'keep' | 'discard' | 'build' | 'self-modify' | 'candidate-resume' | 'candidate-recovery-failed'
  /** 结果。 */
  readonly outcome: 'switched' | 'failed'
  /** 换下的 release id；首启与无来源时省略。 */
  readonly from?: string
  /** 目标 release id。 */
  readonly to?: string
  /** 失败说明；成功时省略。 */
  readonly error?: string
}

/** supervisor 拥有的 world 指针与候选。 */
export interface SupervisorState {
  /** 状态格式；其他值直接报错。 */
  readonly format: typeof SUPERVISOR_STATE_FORMAT
  /** 初始 home 快照身份；候选 home 继承它的谱系。 */
  readonly homeId: string
  /** 当前 world（artifact + home）。 */
  readonly current: WorldRef | null
  /** 上一可用 world。 */
  readonly previous: WorldRef | null
  /** 正在准备的候选；没有时省略。 */
  readonly candidate?: CandidateRef
  /** 只追加的切换/失败记录。 */
  readonly journal: readonly JournalEntry[]
}

/**
 * supervisor 自己的目录：`<home>/supervisor`。
 * @param home - 初始 harness home。
 * @returns 目录路径。
 */
export function supervisorDir(home: string): string {
  return join(home, 'supervisor')
}

/**
 * 状态文件路径。
 * @param home - 初始 harness home。
 * @returns 路径。
 */
export function stateFile(home: string): string {
  return join(supervisorDir(home), 'state.json')
}

/**
 * 单实例锁文件路径。
 * @param home - 初始 harness home。
 * @returns 路径。
 */
export function lockFile(home: string): string {
  return join(supervisorDir(home), 'supervisor.lock')
}

/**
 * 断言值是非空字符串。
 * @param value - 待检查值。
 * @param where - 出错时点名的位置。
 * @returns 字符串。
 */
function textAt(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SupervisorError('state-invalid', `${where} must be a non-empty string`)
  }
  return value
}

/**
 * 校验并读出一个 world 引用。
 * @param value - 原始值。
 * @param where - 出错位置。
 * @returns world 或 null。
 */
function worldOf(value: unknown, where: string): WorldRef | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new SupervisorError('state-invalid', `${where} must be an object or null`)
  }
  const world = value as Record<string, unknown>
  return Object.freeze({
    releaseId: textAt(world.releaseId, `${where}.releaseId`),
    name: textAt(world.name, `${where}.name`),
    directory: textAt(world.directory, `${where}.directory`),
    schema: textAt(world.schema, `${where}.schema`),
    hostdEntry: textAt(world.hostdEntry, `${where}.hostdEntry`),
    home: textAt(world.home, `${where}.home`),
    homeId: textAt(world.homeId, `${where}.homeId`),
  })
}

/**
 * 校验并读出一个候选引用。
 * @param value - 原始值。
 * @returns 候选。
 */
function candidateOf(value: unknown): CandidateRef | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new SupervisorError('state-invalid', 'state.json.candidate must be an object when present')
  }
  const candidate = value as Record<string, unknown>
  const releaseRaw = candidate.release
  if (typeof releaseRaw !== 'object' || releaseRaw === null || Array.isArray(releaseRaw)) {
    throw new SupervisorError('state-invalid', 'state.json.candidate.release must be an object')
  }
  const release = releaseRaw as Record<string, unknown>
  if (typeof candidate.port !== 'number' || !Number.isInteger(candidate.port) || candidate.port <= 0) {
    throw new SupervisorError('state-invalid', 'state.json.candidate.port must be a positive integer')
  }
  if (typeof candidate.createdAt !== 'number' || !Number.isFinite(candidate.createdAt)) {
    throw new SupervisorError('state-invalid', 'state.json.candidate.createdAt must be a finite number')
  }
  if (candidate.kind !== 'world' && candidate.kind !== 'shell') {
    throw new SupervisorError('state-invalid', 'state.json.candidate.kind must be world or shell')
  }
  return Object.freeze({
    id: textAt(candidate.id, 'state.json.candidate.id'),
    kind: candidate.kind,
    release: Object.freeze({
      releaseId: textAt(release.releaseId, 'state.json.candidate.release.releaseId'),
      name: textAt(release.name, 'state.json.candidate.release.name'),
      directory: textAt(release.directory, 'state.json.candidate.release.directory'),
      schema: textAt(release.schema, 'state.json.candidate.release.schema'),
      hostdEntry: textAt(release.hostdEntry, 'state.json.candidate.release.hostdEntry'),
    }),
    home: textAt(candidate.home, 'state.json.candidate.home'),
    homeId: textAt(candidate.homeId, 'state.json.candidate.homeId'),
    url: textAt(candidate.url, 'state.json.candidate.url'),
    previewUrl: textAt(candidate.previewUrl, 'state.json.candidate.previewUrl'),
    port: candidate.port,
    createdAt: candidate.createdAt,
  })
}

/**
 * 校验并读出 state.json。
 *
 * 文件不存在返回 undefined（由调用方决定是 bootstrap 还是报错）；坏 JSON、未知
 * 格式版本、字段缺失都明确失败，不补默认值。
 * @param home - 初始 harness home。
 * @returns 状态；文件不存在时 undefined。
 */
export async function readSupervisorState(home: string): Promise<SupervisorState | undefined> {
  let text: string
  try {
    text = await readFile(stateFile(home), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new SupervisorError('state-invalid', `state.json is not valid JSON: ${String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SupervisorError('state-invalid', 'state.json must contain an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.format !== SUPERVISOR_STATE_FORMAT) {
    throw new SupervisorError('state-invalid', `state.json format must be ${SUPERVISOR_STATE_FORMAT}`)
  }
  const homeId = textAt(record.homeId, 'state.json.homeId')
  const current = worldOf(record.current, 'state.json.current')
  const previous = worldOf(record.previous, 'state.json.previous')
  const candidate = candidateOf(record.candidate)
  const rawJournal = record.journal
  if (!Array.isArray(rawJournal)) {
    throw new SupervisorError('state-invalid', 'state.json.journal must be an array')
  }
  // `discard` 保留在允许集合里：旧 journal 里可能写着它，读状态不能因此失败。
  const actions = ['bootstrap', 'boot', 'fallback', 'rollback', 'hostd-exit', 'candidate', 'cancel', 'keep', 'discard', 'build', 'self-modify', 'candidate-resume', 'candidate-recovery-failed']
  const journal: JournalEntry[] = rawJournal.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new SupervisorError('state-invalid', `state.json.journal[${index}] must be an object`)
    }
    const item = entry as Record<string, unknown>
    if (typeof item.at !== 'number' || !Number.isFinite(item.at)) {
      throw new SupervisorError('state-invalid', `state.json.journal[${index}].at must be a finite number`)
    }
    if (typeof item.action !== 'string' || !actions.includes(item.action)) {
      throw new SupervisorError('state-invalid', `state.json.journal[${index}].action is invalid`)
    }
    if (item.outcome !== 'switched' && item.outcome !== 'failed') {
      throw new SupervisorError('state-invalid', `state.json.journal[${index}].outcome is invalid`)
    }
    return {
      at: item.at,
      action: item.action as JournalEntry['action'],
      outcome: item.outcome,
      ...(typeof item.from === 'string' ? { from: item.from } : {}),
      ...(typeof item.to === 'string' ? { to: item.to } : {}),
      ...(typeof item.error === 'string' ? { error: item.error } : {}),
    }
  })
  return Object.freeze({
    format: SUPERVISOR_STATE_FORMAT,
    homeId,
    current,
    previous,
    ...(candidate === undefined ? {} : { candidate }),
    journal: Object.freeze(journal),
  })
}

/**
 * 原子写 state.json。
 * @param home - 初始 harness home。
 * @param state - 新状态。
 */
export async function writeSupervisorState(home: string, state: SupervisorState): Promise<void> {
  if (state.format !== SUPERVISOR_STATE_FORMAT) {
    throw new SupervisorError('state-invalid', `refusing to write format ${String(state.format)}`)
  }
  await mkdir(supervisorDir(home), { recursive: true })
  await writeFileAtomic(stateFile(home), `${JSON.stringify(state, null, 2)}\n`, { permissions: 0o644 })
}

/**
 * 追加一条 journal 并落盘。
 * @param home - 初始 harness home。
 * @param state - 当前状态。
 * @param entry - 新记录。
 * @returns 写入后的状态。
 */
export async function appendJournal(home: string, state: SupervisorState, entry: JournalEntry): Promise<SupervisorState> {
  const next: SupervisorState = {
    ...state,
    journal: Object.freeze([...state.journal, entry]),
  }
  await writeSupervisorState(home, next)
  return next
}
