/**
 * supervisor 的状态与错误词汇：world 指针（artifact + 来源提交）、候选、journal。
 *
 * `state.json` 是 supervisor 独占的：current/previous 各是一份 release artifact，
 * 加一个可缺省的 `sourceCommit`——这份 world 是从哪个源码提交构建的。candidate 是
 * 正在准备的候选。home 只有一个（`<home>`），它的身份在 `<home>/home.json`，
 * 不在 world 指针里。hostd 与壳都不写这个文件。
 *
 * `sourceCommit` 缺失表示来源未知：`bootstrap --from-repo` 在干净工作区写下 HEAD，
 * 脏工作区与外部装入的 artifact 没有能描述内容的提交，就省略——不编一个填进去；
 * 下一次从源码 keep 会把它建立起来。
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
  | 'no-source'
  | 'candidate-exists'
  | 'candidate-not-ready'
  | 'candidate-home-failed'
  | 'candidate-unhealthy'
  | 'candidate-identity-changed'
  | 'shell-candidate-invalid'
  | 'self-modify-failed'
  | 'self-modify-timeout'
  | 'self-modify-no-change'
  | 'gate-failed'
  | 'schema-mismatch'
  | 'boot-timeout'
  | 'boot-failed'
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
export const SUPERVISOR_STATE_FORMAT = 'harness.supervisor/4'

/** 一个 world 就是一份 release artifact 加上它的源码来源；home 不随 world 切换。 */
export type WorldRef = ReleaseRef & {
  /** 这份 world 构建自哪个提交；来源未知（外部装入）时省略。 */
  readonly sourceCommit?: string
}

/** 一个候选：world（A，跑在独立的空 scratch home）或 shell（B，只换壳）。 */
export interface CandidateRef {
  /** 候选 id。 */
  readonly id: string
  /** 候选种类。 */
  readonly kind: 'world' | 'shell'
  /** 候选的 release artifact。 */
  readonly release: ReleaseRef
  /**
   * 候选源码对应的提交；从 artifact 直接装入的候选没有来源，省略。
   *
   * keep 靠它把源码落回 live 仓库；没有它就 keep 不了。
   */
  readonly commit?: string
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
   * `candidate-resume` / `candidate-recovery-failed` 记录重启时候选恢复的两种结局；
   * `source` 记录源码落回与回退（`commit` 是被落回或回退的提交）。
   */
  readonly action: 'bootstrap' | 'boot' | 'fallback' | 'rollback' | 'hostd-exit' | 'candidate' | 'cancel' | 'keep' | 'build' | 'self-modify' | 'source' | 'candidate-resume' | 'candidate-recovery-failed'
  /** 结果。 */
  readonly outcome: 'switched' | 'failed'
  /** 换下的 release id；首启与无来源时省略。 */
  readonly from?: string
  /** 目标 release id。 */
  readonly to?: string
  /** `source` 动作落回或回退的提交。 */
  readonly commit?: string
  /** 失败说明；成功时省略。 */
  readonly error?: string
}

/** supervisor 拥有的 world 指针与候选。 */
export interface SupervisorState {
  /** 状态格式；其他值直接报错。 */
  readonly format: typeof SUPERVISOR_STATE_FORMAT
  /** 当前 world（只有 artifact；数据始终是 live home）。 */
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
 * @param home - live harness home。
 * @returns 目录路径。
 */
export function supervisorDir(home: string): string {
  return join(home, 'supervisor')
}

/**
 * 状态文件路径。
 * @param home - live harness home。
 * @returns 路径。
 */
export function stateFile(home: string): string {
  return join(supervisorDir(home), 'state.json')
}

/**
 * 单实例锁文件路径。
 * @param home - live harness home。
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
  const sourceCommit = world.sourceCommit
  if (sourceCommit !== undefined && (typeof sourceCommit !== 'string' || sourceCommit.trim() === '')) {
    throw new SupervisorError('state-invalid', `${where}.sourceCommit must be a non-empty string when present`)
  }
  return Object.freeze({
    releaseId: textAt(world.releaseId, `${where}.releaseId`),
    name: textAt(world.name, `${where}.name`),
    directory: textAt(world.directory, `${where}.directory`),
    schema: textAt(world.schema, `${where}.schema`),
    hostdEntry: textAt(world.hostdEntry, `${where}.hostdEntry`),
    ...(typeof sourceCommit === 'string' ? { sourceCommit } : {}),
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
  const commit = candidate.commit
  if (commit !== undefined && (typeof commit !== 'string' || commit.trim() === '')) {
    throw new SupervisorError('state-invalid', 'state.json.candidate.commit must be a non-empty string when present')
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
    ...(typeof commit === 'string' ? { commit } : {}),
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
 * @param home - live harness home。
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
  if (record.format === 'harness.supervisor/2') {
    throw new SupervisorError(
      'state-invalid',
      'state.json uses harness.supervisor/2, where each world carried its own home copy (home/homeId); that format is no longer readable. Delete the old state and bootstrap a fresh one against the single live home.',
    )
  }
  if (record.format === 'harness.supervisor/3') {
    throw new SupervisorError(
      'state-invalid',
      'state.json uses harness.supervisor/3, which has no sourceCommit on the world pointer, so the running world cannot be tied to a source commit. Bootstrap a fresh state against the single live home and an installed artifact.',
    )
  }
  if (record.format !== SUPERVISOR_STATE_FORMAT) {
    throw new SupervisorError('state-invalid', `state.json format must be ${SUPERVISOR_STATE_FORMAT}`)
  }
  const current = worldOf(record.current, 'state.json.current')
  const previous = worldOf(record.previous, 'state.json.previous')
  const candidate = candidateOf(record.candidate)
  const rawJournal = record.journal
  if (!Array.isArray(rawJournal)) {
    throw new SupervisorError('state-invalid', 'state.json.journal must be an array')
  }
  // 旧 journal 里的 `discard` 只存在于 harness.supervisor/2；那一版已在上面拒绝，
  // 所以当前格式的 action 集合里不再有它。
  const actions = ['bootstrap', 'boot', 'fallback', 'rollback', 'hostd-exit', 'candidate', 'cancel', 'keep', 'build', 'self-modify', 'source', 'candidate-resume', 'candidate-recovery-failed']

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
      ...(typeof item.commit === 'string' ? { commit: item.commit } : {}),
      ...(typeof item.error === 'string' ? { error: item.error } : {}),
    }
  })
  return Object.freeze({
    format: SUPERVISOR_STATE_FORMAT,
    current,
    previous,
    ...(candidate === undefined ? {} : { candidate }),
    journal: Object.freeze(journal),
  })
}

/**
 * 原子写 state.json。
 * @param home - live harness home。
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
 * @param home - live harness home。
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
