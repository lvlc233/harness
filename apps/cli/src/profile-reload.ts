/**
 * chat 的 profile 热重载：重新解析清单、按新行重建 harness，沿用当前会话 id。
 *
 * CLI 的 REPL 绑定在具体 agent 上，不能在轮次中途换 harness；调用方在两次输入
 * 之间调一次本函数，重建成功才替换并释放旧 harness，失败则保留旧 harness 继续
 * 用。Web 宿主用同一套“先建新的、再放旧的”顺序，只是它可以在任意时刻换掉
 * SessionHost。
 *
 * @module @new-harness/cli/profile-reload
 */

import { loadProfile } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'

/** 热重载的一次结果。 */
export type ProfileReloadResult<T> =
  | {
    /** 重建成功，`harness` 已可替换旧实例。 */
    readonly status: 'reloaded'
    /** 新建的 harness。 */
    readonly harness: T
    /** 生效的 profile。 */
    readonly profile: ResolvedProfile
    /** 新 profile 解析期的 warning；调用方决定写到哪里。 */
    readonly warnings: readonly string[]
  }
  | {
    /** 重建失败，旧 harness 仍然可用。 */
    readonly status: 'failed'
    /** 失败原因，一行可读文本。 */
    readonly message: string
  }

/** `reloadProfileHarness()` 的选项。 */
export interface ReloadProfileHarnessOptions<T> {
  /** base home，`profiles/` 的容器。 */
  readonly baseHome: string
  /** profile 目录名。 */
  readonly profileName: string
  /** 当前 harness；重建成功后才释放。 */
  readonly current: T
  /** 当前会话 id；重建时沿用，热重载不换会话。 */
  readonly sessionId: string
  /**
   * 用新 profile 重建 harness。
   * @param profile - 新解析的 profile。
   * @param sessionId - 必须沿用的会话 id。
   * @returns 新 harness。
   */
  readonly build: (profile: ResolvedProfile, sessionId: string) => Promise<T>
  /**
   * 释放被替换掉的 harness。
   * @param harness - 旧 harness。
   */
  readonly dispose: (harness: T) => Promise<void>
}

/**
 * 把任意错误压成一行可读文本。
 * @param error - 捕获到的错误。
 * @returns 错误消息或字符串化结果。
 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 重读 profile 并重建 harness，成功时释放旧 harness。
 *
 * 顺序固定为“解析清单 → 建新 harness → 释放旧的”：任何一步失败都返回
 * `failed`，旧 harness 不被释放，调用方继续用它。`dispose` 失败不推翻重建
 * 结果——新 harness 已经可用，释放旧实例的报错只作为 warning 带回。
 *
 * @param options - home、profile 名、当前 harness 与会话 id，以及 build/dispose。
 * @returns 重建结果；失败只带原因，不抛错。
 */
export async function reloadProfileHarness<T>(
  options: ReloadProfileHarnessOptions<T>,
): Promise<ProfileReloadResult<T>> {
  let profile: ResolvedProfile
  try {
    profile = await loadProfile(options.baseHome, options.profileName)
  } catch (error) {
    return { status: 'failed', message: describe(error) }
  }
  let harness: T
  try {
    harness = await options.build(profile, options.sessionId)
  } catch (error) {
    return { status: 'failed', message: describe(error) }
  }
  const warnings = [...profile.warnings]
  try {
    await options.dispose(options.current)
  } catch (error) {
    warnings.push(`harness dispose failed: ${describe(error)}`)
  }
  return { status: 'reloaded', harness, profile, warnings }
}
