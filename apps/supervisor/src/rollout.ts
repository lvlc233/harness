/**
 * rollout：把 supervisor 的 live repo 当前工作区发布成 current release。
 *
 * rollout 只做“源码就位”：从 repo HEAD 建候选 worktree，把 repo 里未提交的工作区
 * 改动（已跟踪文件的修改/删除/重命名与未跟踪的新文件）同步进去，提交成一个提交；
 * 之后按这个提交改到的路径构建、候选、keep。分类、构建与取舍由 supervisor 复用
 * 现有 build/identity 判据完成；这里不另造哈希，也不碰指针或 artifact。
 *
 * @module @new-harness/supervisor/rollout
 */

import { execFile } from 'node:child_process'
import { cp, mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { GateCheck } from './gate.ts'
import type { WorldRef } from './state.ts'

const run = promisify(execFile)

/** rollout 的一个步骤；失败时错误里点名走到哪一步。 */
export type RolloutStep =
  | 'worktree'
  | 'sync'
  | 'commit'
  | 'build'
  | 'candidate'
  | 'keep'
  | 'source-land'

/** rollout 发布的一份 release。 */
export interface RolloutRelease {
  /** 发布种类：world（hostd/packages）、full（hostd 与壳同源）或 shell。 */
  readonly kind: 'world' | 'full' | 'shell'
  /** 产物内容 id。 */
  readonly releaseId: string
  /** artifact 目录绝对路径。 */
  readonly artifactDir: string
}

/** rollout 的结果；CLI 原样打成一行 JSON。 */
export interface RolloutResult {
  /** 本次变异了什么；source 表示只有 docs/tests/scripts 等源码改动。 */
  readonly kind: 'world' | 'full' | 'shell' | 'source'
  /** 本次发布用的提交；就是 live repo 现在前进到的提交。 */
  readonly commit: string
  /** 发布时门槛跑过的检查；只改源码时为 undefined。 */
  readonly checks?: readonly GateCheck[]
  /** 本次发布的 release；source 时为空。 */
  readonly releases: readonly RolloutRelease[]
  /** rollout 结束时的 current。 */
  readonly current: WorldRef
  /** 本次发布用的候选 worktree。 */
  readonly worktree: {
    /** worktree id（`worktree remove --id` 用它）。 */
    readonly id: string
    /** worktree 绝对路径。 */
    readonly path: string
  }
}

/** rollout 的明确失败：哪一步失败、之前完成了哪些步、原始原因。 */
export class RolloutError extends Error {
  /** 错误分类。 */
  readonly code = 'rollout-failed' as const
  /** 失败的步骤。 */
  readonly step: RolloutStep
  /** 失败前已经完成的步骤，按执行顺序。 */
  readonly completed: readonly RolloutStep[]

  /**
   * @param step - 失败的步骤。
   * @param completed - 失败前已完成的步骤。
   * @param cause - 原始错误或原因。
   */
  constructor(step: RolloutStep, completed: readonly RolloutStep[], cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    const done = completed.length === 0 ? 'none' : completed.join(', ')
    super(`rollout failed at step "${step}": ${reason}; completed steps: ${done}`)
    this.name = 'RolloutError'
    this.step = step
    this.completed = Object.freeze([...completed])
  }
}

/**
 * 把 repo 的未提交工作区改动同步进候选 worktree。
 *
 * 候选 worktree 建在 repo 的 HEAD 上；rollout 发布的是“当前仓库”，所以 repo 里
 * 已跟踪文件的修改、删除、重命名，以及未跟踪的新文件，都要原样进 worktree。
 * 只按 `git status` 报告的文件搬运，不动 worktree 的 git 元数据，也不改 repo；
 * 忽略的构建产物（dist、node_modules）不进 worktree，由构建自己生成。
 * @param repo - live repo 根目录。
 * @param worktree - 候选 worktree 根目录。
 */
export async function syncRepoWorkingTree(repo: string, worktree: string): Promise<void> {
  const { stdout } = await run('git', ['-C', repo, 'status', '--porcelain', '-z', '-uall'], {
    maxBuffer: 16 * 1024 * 1024,
  })
  const tokens = stdout.split('\0')
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index]
    if (entry === undefined || entry === '') continue
    const status = entry.slice(0, 2)
    const relative = entry.slice(3)
    if (status.includes('R') || status.includes('C')) {
      // 重命名/复制的原始路径在下一个 NUL 槽；重命名时 HEAD 版本的旧文件要从
      // worktree 删掉，否则它会作为残留源码参与构建。
      const original = tokens[index + 1]
      index += 1
      if (status.includes('R') && original !== undefined && original !== '') {
        await rm(join(worktree, original), { recursive: true, force: true })
      }
    }
    if (status.includes('D')) {
      await rm(join(worktree, relative), { recursive: true, force: true })
      continue
    }
    const target = join(worktree, relative)
    await mkdir(dirname(target), { recursive: true })
    await cp(join(repo, relative), target, { recursive: true, force: true })
  }
}
