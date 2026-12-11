/**
 * live repo 的源码落回：把候选 worktree 的改动变成一个提交，再让 live 仓库前进到它。
 *
 * 只有三个动作，各管一件事：
 *
 * - `commitWorktree`：在候选 worktree（scratch 分支）里提交。这不是发布——live 仓库
 *   的分支没动，worktree 坏了删掉就没了。
 * - `landCommit`：把那个提交落到 live 仓库的当前分支。树状态只有两种是成立的：
 *   工作区等于提交的父提交（干净，快进），或工作区已经等于提交本身（rollout 把
 *   工作区同步进过 worktree，采纳即可）。其它情况明确失败，不猜、不合并。
 * - `revertCommit`：用一条 revert 提交把内容退回去。不用 `reset --hard`，因为它会
 *   连 keep 之后别人写的提交一起抹掉；revert 只增不减。
 *
 * 失败全部明确：不是 git 仓库、detached HEAD、源有未提交改动、源已前进、工作区
 * 与提交对不上、冲突。冲突时先 `revert --abort` 再把状态交回去，不留半截 revert。
 *
 * @module @new-harness/supervisor/gitrepo
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** 源码操作的错误分类。 */
export type SourceErrorCode =
  | 'repo-not-git'
  | 'source-detached'
  | 'source-dirty'
  | 'source-moved'
  | 'source-changed'
  | 'no-changes'
  | 'commit-failed'
  | 'revert-conflict'
  | 'revert-failed'
  | 'git-failed'

/** 源码操作的明确失败。 */
export class SourceError extends Error {
  /** 错误分类。 */
  readonly code: SourceErrorCode

  /**
   * @param code - 错误分类。
   * @param message - 给人读的说明。
   */
  constructor(code: SourceErrorCode, message: string) {
    super(message)
    this.name = 'SourceError'
    this.code = code
  }
}

/** 一次 git 调用的原始结果；不抛异常，由调用方决定怎么处理。 */
interface GitResult {
  /** 退出码；被信号杀掉时为 1。 */
  readonly code: number
  /** 标准输出。 */
  readonly stdout: string
  /** 标准错误。 */
  readonly stderr: string
}

/** 一次源码落回的结果。 */
export interface LandedCommit {
  /** 落回后的 HEAD 提交。 */
  readonly commit: string
  /** 落回方式：已经在 HEAD 上，干净快进，或采纳已经等于提交内容的工作区。 */
  readonly mode: 'already' | 'fast-forward' | 'adopt'
}

/**
 * 跑一次 git，不抛异常。
 * @param repo - 仓库目录（`-C` 的目标）。
 * @param args - 子命令与参数。
 * @param env - 追加的环境变量。
 * @returns 退出码与输出。
 */
async function git(repo: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<GitResult> {
  try {
    const { stdout, stderr } = await run('git', ['-C', repo, ...args], {
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown }
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: typeof failure.stdout === 'string' ? failure.stdout : '',
      stderr: typeof failure.stderr === 'string' && failure.stderr !== ''
        ? failure.stderr
        : (typeof failure.message === 'string' ? failure.message : String(error)),
    }
  }
}

/**
 * 把 git 的输出压成一行给人看。
 * @param result - git 结果。
 * @returns 说明文本。
 */
function outputOf(result: GitResult): string {
  return [...result.stderr.split(/\r?\n/), ...result.stdout.split(/\r?\n/)]
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join(' | ')
}

/**
 * 确认目录是 git 工作树，返回仓库根。
 * @param repo - 目录。
 * @returns 仓库根绝对路径。
 */
export async function repoRoot(repo: string): Promise<string> {
  const absolute = resolve(repo)
  const result = await git(absolute, ['rev-parse', '--show-toplevel'])
  if (result.code !== 0) {
    throw new SourceError('repo-not-git', `${absolute} is not a git working tree: ${outputOf(result)}`)
  }
  return resolve(result.stdout.trim())
}

/**
 * 读 HEAD 提交。
 * @param repo - 仓库目录。
 * @returns 提交 sha。
 */
export async function headCommit(repo: string): Promise<string> {
  const result = await git(repo, ['rev-parse', 'HEAD'])
  if (result.code !== 0) {
    throw new SourceError('repo-not-git', `cannot read HEAD of ${repo}: ${outputOf(result)}`)
  }
  return result.stdout.trim()
}

/**
 * 读当前分支名；detached 时明确失败（落回必须有分支可推）。
 * @param repo - 仓库目录。
 * @returns 分支名。
 */
export async function currentBranch(repo: string): Promise<string> {
  const result = await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (result.code !== 0 || result.stdout.trim() === '') {
    throw new SourceError('source-detached', `${repo} has a detached HEAD; check out a branch before landing a commit`)
  }
  return result.stdout.trim()
}

/**
 * 读工作区状态（含未跟踪文件，按路径排序）。
 * @param repo - 仓库目录。
 * @returns 每条一行；干净时是空数组。
 */
export async function worktreeChanges(repo: string): Promise<string[]> {
  const result = await git(repo, ['status', '--porcelain', '-z', '-uall'])
  if (result.code !== 0) {
    throw new SourceError('repo-not-git', `cannot read status of ${repo}: ${outputOf(result)}`)
  }
  return result.stdout.split('\0').filter((entry) => entry !== '')
}

/**
 * 要求工作区干净；脏了就失败，并把前几条路径交回去。
 * @param repo - 仓库目录。
 * @param why - 为什么这里要求干净（写进错误）。
 */
export async function requireClean(repo: string, why: string): Promise<void> {
  const changes = await worktreeChanges(repo)
  if (changes.length === 0) return
  throw new SourceError(
    'source-dirty',
    `${repo} has uncommitted changes (${changes.slice(0, 8).map((entry) => entry.slice(3)).join(', ')}); ${why}`,
  )
}

/**
 * 在候选 worktree 里提交全部改动。
 * @param request - worktree 路径与提交标题。
 * @returns 新提交与它的父提交。
 */
export async function commitWorktree(request: {
  readonly worktree: string
  readonly subject: string
  readonly body?: string
}): Promise<{ readonly commit: string; readonly parent: string }> {
  const worktree = resolve(request.worktree)
  const before = await worktreeChanges(worktree)
  if (before.length === 0) {
    throw new SourceError('no-changes', `${worktree} has no changes to commit`)
  }
  const added = await git(worktree, ['add', '-A'])
  if (added.code !== 0) {
    throw new SourceError('commit-failed', `git add failed in ${worktree}: ${outputOf(added)}`)
  }
  const message = request.body === undefined ? request.subject : `${request.subject}\n\n${request.body}`
  const committed = await git(worktree, ['commit', '-m', message])
  if (committed.code !== 0) {
    throw new SourceError('commit-failed', `git commit failed in ${worktree}: ${outputOf(committed)}`)
  }
  const commit = (await git(worktree, ['rev-parse', 'HEAD'])).stdout.trim()
  const parentResult = await git(worktree, ['rev-parse', 'HEAD^'])
  if (parentResult.code !== 0) {
    throw new SourceError('commit-failed', `commit ${commit} has no parent in ${worktree}; candidates are committed on top of an existing history`)
  }
  return { commit, parent: parentResult.stdout.trim() }
}

/**
 * 列出一次提交改到的路径。
 * @param worktree - 提交所在的 worktree（用在上面跑 diff-tree，输出与仓库相对路径）。
 * @param commit - 提交。
 * @returns 相对路径列表。
 */
export async function commitPaths(worktree: string, commit: string): Promise<string[]> {
  const result = await git(worktree, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', commit])
  if (result.code !== 0) {
    throw new SourceError('git-failed', `cannot list paths of ${commit} in ${worktree}: ${outputOf(result)}`)
  }
  return result.stdout.split('\0').filter((entry) => entry !== '').map((entry) => entry.replaceAll('\\', '/'))
}

/**
 * 列出两个提交之间改到的路径（相对路径，`from` 是较旧的一端）。
 * @param repo - 仓库目录。
 * @param from - 起点提交；省略时用 `to` 的父提交。
 * @param to - 终点提交。
 * @returns 相对路径列表。
 */
export async function changedPathsBetween(repo: string, from: string, to: string): Promise<string[]> {
  const result = await git(repo, ['diff', '--name-only', '-z', from, to])
  if (result.code !== 0) {
    throw new SourceError('git-failed', `cannot diff ${from.slice(0, 8)}..${to.slice(0, 8)} in ${repo}: ${outputOf(result)}`)
  }
  return result.stdout.split('\0').filter((entry) => entry !== '').map((entry) => entry.replaceAll('\\', '/'))
}

/**
 * 读一个提交的树 id。
 * @param repo - 仓库目录。
 * @param commit - 提交或树。
 * @returns 树 id。
 */
async function treeOf(repo: string, commit: string): Promise<string> {
  const result = await git(repo, ['rev-parse', `${commit}^{tree}`])
  if (result.code !== 0) {
    throw new SourceError('git-failed', `cannot read the tree of ${commit} in ${repo}: ${outputOf(result)}`)
  }
  return result.stdout.trim()
}

/**
 * 算工作区（含未跟踪、不含忽略）对应的树 id。
 *
 * 用一个临时 index，不碰仓库的真实 index：调用方要的是「现在的文件是什么」，
 * 不想要一次 `git add` 的副作用。
 * @param repo - 仓库目录。
 * @returns 树 id。
 */
export async function workingTree(repo: string): Promise<string> {
  const index = join(tmpdir(), `harness-source-${randomUUID()}.index`)
  try {
    // 索引文件必须不存在：git 会新建它；先建一个空文件会被当成坏索引。
    const env = { GIT_INDEX_FILE: index }
    const added = await git(repo, ['add', '-A'], env)
    if (added.code !== 0) {
      throw new SourceError('git-failed', `cannot stage ${repo} for a tree comparison: ${outputOf(added)}`)
    }
    const written = await git(repo, ['write-tree'], env)
    if (written.code !== 0) {
      throw new SourceError('git-failed', `cannot write the tree of ${repo}: ${outputOf(written)}`)
    }
    return written.stdout.trim()
  } finally {
    await unlink(index).catch(() => undefined)
  }
}

/**
 * 把一个提交落到 live 仓库的当前分支。
 *
 * 只有两种状态成立：工作区等于提交的父提交（干净，快进）；或工作区已经等于提交
 * 本身（rollout 同步过，采纳）。其它状态说明源码在构建期间变了，明确失败。
 * @param request - 仓库目录与提交。
 * @returns 落回后的提交与方式。
 */
export async function landCommit(request: {
  readonly repo: string
  readonly commit: string
}): Promise<LandedCommit> {
  const repo = resolve(request.repo)
  await currentBranch(repo)
  const head = await headCommit(repo)
  if (head === request.commit) {
    // 源码已经在这个提交上：keep 是幂等的，落回无事可做。
    return { commit: request.commit, mode: 'already' }
  }
  const parentResult = await git(repo, ['rev-parse', `${request.commit}^`])
  if (parentResult.code !== 0) {
    throw new SourceError('commit-failed', `commit ${request.commit} has no parent; it cannot be landed on ${repo}`)
  }
  const parent = parentResult.stdout.trim()
  if (head !== parent) {
    throw new SourceError(
      'source-moved',
      `${repo} HEAD is ${head.slice(0, 8)} but the candidate was committed on ${parent.slice(0, 8)}; the source moved while the candidate was built, so its artifact is not this source`,
    )
  }
  const [pending, commitTree, parentTree] = await Promise.all([
    workingTree(repo),
    treeOf(repo, request.commit),
    treeOf(repo, parent),
  ])
  if (pending === parentTree) {
    const merged = await git(repo, ['merge', '--ff-only', request.commit])
    if (merged.code !== 0) {
      throw new SourceError('git-failed', `cannot fast-forward ${repo} to ${request.commit.slice(0, 8)}: ${outputOf(merged)}`)
    }
    return { commit: request.commit, mode: 'fast-forward' }
  }
  if (pending === commitTree) {
    // 工作区的内容就是提交本身（rollout 把工作区同步进 worktree 后提交）：
    // 采纳该提交，工作区不会丢任何字节。
    const reset = await git(repo, ['reset', '--hard', request.commit])
    if (reset.code !== 0) {
      throw new SourceError('git-failed', `cannot adopt ${request.commit.slice(0, 8)} into ${repo}: ${outputOf(reset)}`)
    }
    return { commit: request.commit, mode: 'adopt' }
  }
  throw new SourceError(
    'source-changed',
    `${repo} working tree matches neither ${parent.slice(0, 8)} nor ${request.commit.slice(0, 8)}; the source changed while the candidate was built, so landing would overwrite it`,
  )
}

/**
 * 用一条 revert 提交把某个提交的内容退回去。
 *
 * 提交本身没有改动内容时（例如一条空提交），git 拒绝产生空 revert：此时源码已经
 * 等于要退回的状态，直接返回 HEAD，不算失败。
 * @param request - 仓库目录与要回退的提交。
 * @returns revert 提交；无需改动时就是当前 HEAD。
 */
export async function revertCommit(request: {
  readonly repo: string
  readonly commit: string
}): Promise<string> {
  const repo = resolve(request.repo)
  await currentBranch(repo)
  const reverted = await git(repo, ['revert', '--no-edit', request.commit])
  if (reverted.code !== 0) {
    if (outputOf(reverted).includes('nothing to commit')) {
      return await headCommit(repo)
    }
    // 冲突时 git 停在 revert 中间：先 abort 回到干净状态，再把原因交回去，
    // 不让仓库留在半个 revert 里。
    const aborted = await git(repo, ['revert', '--abort'])
    throw new SourceError(
      aborted.code === 0 ? 'revert-conflict' : 'revert-failed',
      `cannot revert ${request.commit.slice(0, 8)} in ${repo}: ${outputOf(reverted)}${aborted.code === 0 ? '; the revert was aborted and nothing changed' : `; aborting the revert also failed: ${outputOf(aborted)}`}`,
    )
  }
  return await headCommit(repo)
}
