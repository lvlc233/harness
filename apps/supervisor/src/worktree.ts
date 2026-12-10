/**
 * 候选 worktree：agent 自我修改用的源代码副本。
 *
 * 它只是手段：从 live repo 的当前 commit 建一条 `candidate/<id>` 分支到
 * `<home>/worktrees/<id>`，让自我修改会话的 cwd 指向那里。live 工作区一个文件
 * 都不改；候选坏了只影响候选。登记表是 supervisor 独占的
 * `<home>/supervisor/worktrees.json`。
 *
 * 失败全部明确：repo 不是 git、id 非法/重复、worktree 不存在、git 命令失败。
 *
 * @module @new-harness/supervisor/worktree
 */

import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, unlink } from 'node:fs/promises'
import { removeLinkedTree } from './links.ts'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { supervisorDir } from './state.ts'

const run = promisify(execFile)

/** worktree 错误分类。 */
export type WorktreeErrorCode =
  | 'repo-not-git'
  | 'invalid-id'
  | 'worktree-conflict'
  | 'worktree-create-failed'
  | 'worktree-unknown'
  | 'worktree-broken'
  | 'worktree-remove-failed'
  | 'worktree-registry-invalid'

/** worktree 的明确拒绝。 */
export class WorktreeError extends Error {
  /** 错误分类。 */
  readonly code: WorktreeErrorCode

  /**
   * @param code - 错误分类。
   * @param message - 给人读的说明。
   */
  constructor(code: WorktreeErrorCode, message: string) {
    super(message)
    this.name = 'WorktreeError'
    this.code = code
  }
}

/** 一条已登记的候选 worktree。 */
export interface WorktreeEntry {
  /** 候选 id；同时是分支名后缀与目录名。 */
  readonly id: string
  /** git 分支名。 */
  readonly branch: string
  /** worktree 绝对路径。 */
  readonly path: string
  /** 创建时的 commit。 */
  readonly commit: string
  /** 创建时间（毫秒）。 */
  readonly createdAt: number
}

/** 列出的 worktree；broken 表示目录或 git 元数据已经不在。 */
export interface WorktreeStatus extends WorktreeEntry {
  /** 目录仍在且 git 能读到时为 true。 */
  readonly present: boolean
  /** 当前 HEAD；目录没了或 git 读不到时省略。 */
  readonly head?: string
  /** present=false 时的原因。 */
  readonly error?: string
}

/** 登记表文件格式。 */
interface WorktreeRegistry {
  /** 格式版本；不认识就报错。 */
  readonly format: 'harness.supervisor.worktrees/1'
  /** 全部候选。 */
  readonly worktrees: readonly WorktreeEntry[]
}

/** 当前登记表版本。 */
const REGISTRY_FORMAT = 'harness.supervisor.worktrees/1'

/** id 允许的形状：直接进路径与分支名。 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * 登记表路径。
 * @param home - supervisor 的 home。
 * @returns 路径。
 */
function registryFile(home: string): string {
  return join(supervisorDir(home), 'worktrees.json')
}

/**
 * worktree 根目录。
 * @param home - supervisor 的 home。
 * @returns 路径。
 */
export function worktreeRoot(home: string): string {
  return join(home, 'worktrees')
}

/**
 * 读登记表；文件不存在视为空，坏文件报错。
 * @param home - supervisor 的 home。
 * @returns 登记表。
 */
async function readRegistry(home: string): Promise<WorktreeRegistry> {
  let text: string
  try {
    text = await readFile(registryFile(home), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { format: REGISTRY_FORMAT, worktrees: [] }
    }
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new WorktreeError('worktree-registry-invalid', `worktrees.json is not valid JSON: ${String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new WorktreeError('worktree-registry-invalid', 'worktrees.json must contain an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.format !== REGISTRY_FORMAT) {
    throw new WorktreeError('worktree-registry-invalid', `worktrees.json format must be ${REGISTRY_FORMAT}`)
  }
  if (!Array.isArray(record.worktrees)) {
    throw new WorktreeError('worktree-registry-invalid', 'worktrees.json.worktrees must be an array')
  }
  return {
    format: REGISTRY_FORMAT,
    worktrees: record.worktrees.map((entry, index) => {
      if (typeof entry !== 'object' || entry === null) {
        throw new WorktreeError('worktree-registry-invalid', `worktrees.json.worktrees[${index}] must be an object`)
      }
      const item = entry as Record<string, unknown>
      for (const field of ['id', 'branch', 'path', 'commit'] as const) {
        if (typeof item[field] !== 'string' || (item[field] as string).trim() === '') {
          throw new WorktreeError('worktree-registry-invalid', `worktrees.json.worktrees[${index}].${field} must be a non-empty string`)
        }
      }
      if (typeof item.createdAt !== 'number' || !Number.isFinite(item.createdAt)) {
        throw new WorktreeError('worktree-registry-invalid', `worktrees.json.worktrees[${index}].createdAt must be a finite number`)
      }
      return {
        id: item.id as string,
        branch: item.branch as string,
        path: item.path as string,
        commit: item.commit as string,
        createdAt: item.createdAt,
      }
    }),
  }
}

/**
 * 原子写登记表。
 * @param home - supervisor 的 home。
 * @param registry - 新登记表。
 */
async function writeRegistry(home: string, registry: WorktreeRegistry): Promise<void> {
  await mkdir(supervisorDir(home), { recursive: true })
  const { writeFileAtomic } = await import('@new-harness/atomic-write')
  await writeFileAtomic(registryFile(home), `${JSON.stringify(registry, null, 2)}\n`, { permissions: 0o644 })
}

/**
 * 确认目录是一个 git 工作树的根。
 * @param repo - 目录。
 * @returns 仓库根绝对路径。
 */
async function gitRoot(repo: string): Promise<string> {
  const absolute = resolve(repo)
  try {
    const { stdout } = await run('git', ['-C', absolute, 'rev-parse', '--show-toplevel'])
    return resolve(stdout.trim())
  } catch (error) {
    throw new WorktreeError(
      'repo-not-git',
      `workspace ${absolute} is not a git working tree: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * 建一个候选 worktree。
 * @param request - home、repo 与可选 id。
 * @returns 新 worktree。
 */
export async function createWorktree(request: { readonly home: string; readonly repo: string; readonly id?: string; readonly now?: () => number }): Promise<WorktreeEntry> {
  const home = resolve(request.home)
  const repo = await gitRoot(request.repo)
  const id = request.id ?? randomUUID().slice(0, 8)
  if (!ID_PATTERN.test(id)) {
    throw new WorktreeError('invalid-id', `worktree id "${id}" must match ${ID_PATTERN}`)
  }
  const root = worktreeRoot(home)
  const path = resolve(root, id)
  const rel = relative(root, path)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new WorktreeError('invalid-id', `worktree id "${id}" escapes ${root}`)
  }
  const registry = await readRegistry(home)
  if (registry.worktrees.some((entry) => entry.id === id)) {
    throw new WorktreeError('worktree-conflict', `worktree "${id}" is already registered`)
  }
  let commit: string
  try {
    const { stdout } = await run('git', ['-C', repo, 'rev-parse', 'HEAD'])
    commit = stdout.trim()
  } catch (error) {
    throw new WorktreeError('worktree-create-failed', `cannot read HEAD of ${repo}: ${error instanceof Error ? error.message : String(error)}`)
  }
  await mkdir(root, { recursive: true })
  const branch = `candidate/${id}`
  try {
    await run('git', ['-C', repo, 'worktree', 'add', '-b', branch, path, commit])
  } catch (error) {
    await removeLinkedTree(path).catch(() => undefined)
    throw new WorktreeError(
      'worktree-create-failed',
      `git worktree add failed for ${path}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const entry: WorktreeEntry = { id, branch, path, commit, createdAt: (request.now ?? Date.now)() }
  await writeRegistry(home, { format: REGISTRY_FORMAT, worktrees: [...registry.worktrees, entry] })
  return entry
}

/**
 * 列候选 worktree；坏条目如实标 present=false，不隐藏。
 * @param home - supervisor 的 home。
 * @returns 状态列表。
 */
export async function listWorktrees(home: string): Promise<WorktreeStatus[]> {
  const registry = await readRegistry(resolve(home))
  const statuses: WorktreeStatus[] = []
  for (const entry of registry.worktrees) {
    try {
      const { stdout } = await run('git', ['-C', entry.path, 'rev-parse', 'HEAD'])
      statuses.push({ ...entry, present: true, head: stdout.trim() })
    } catch (error) {
      statuses.push({
        ...entry,
        present: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return statuses
}

/**
 * 删一个候选 worktree：git worktree remove、删分支、清登记；路径必须在 worktree 根内。
 * @param request - home、repo 与 id。
 * @returns 被删的条目。
 */
export async function removeWorktree(request: { readonly home: string; readonly repo: string; readonly id: string }): Promise<WorktreeEntry> {
  const home = resolve(request.home)
  if (!ID_PATTERN.test(request.id)) {
    throw new WorktreeError('invalid-id', `worktree id "${request.id}" is invalid`)
  }
  const repo = await gitRoot(request.repo)
  const registry = await readRegistry(home)
  const entry = registry.worktrees.find((candidate) => candidate.id === request.id)
  if (entry === undefined) {
    throw new WorktreeError('worktree-unknown', `worktree "${request.id}" is not registered`)
  }
  const root = worktreeRoot(home)
  const rel = relative(root, resolve(entry.path))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new WorktreeError('worktree-broken', `registered path ${entry.path} is outside ${root}; refusing to delete it`)
  }
  // node_modules 是 build service 指向 live 的稳定链接；git 删除不能穿透它。
  const modulesLink = join(entry.path, 'node_modules')
  const modulesInfo = await lstat(modulesLink).catch(() => undefined)
  if (modulesInfo?.isSymbolicLink() === true) {
    await unlink(modulesLink).catch((error: unknown) => {
      throw new WorktreeError(
        'worktree-remove-failed',
        `cannot unlink node_modules link ${modulesLink} before removing the worktree: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
  }
  try {
    await run('git', ['-C', repo, 'worktree', 'remove', '--force', entry.path])
  } catch (error) {
    // 目录已经不在时 git 会报错；只有确认路径不在才继续清理元数据，否则明确失败。
    const exists = await run('git', ['-C', entry.path, 'rev-parse', '--git-dir']).then(() => true).catch(() => false)
    if (exists) {
      throw new WorktreeError(
        'worktree-remove-failed',
        `git worktree remove failed for ${entry.path}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    await run('git', ['-C', repo, 'worktree', 'prune']).catch(() => undefined)
  }
  await run('git', ['-C', repo, 'branch', '-D', entry.branch]).catch((error: unknown) => {
    throw new WorktreeError(
      'worktree-remove-failed',
      `cannot delete branch ${entry.branch}: ${error instanceof Error ? error.message : String(error)}`,
    )
  })
  await removeLinkedTree(entry.path)
  await writeRegistry(home, {
    format: REGISTRY_FORMAT,
    worktrees: registry.worktrees.filter((candidate) => candidate.id !== request.id),
  })
  return entry
}

