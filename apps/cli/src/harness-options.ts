/**
 * `chat` / `run` 的 flag → `createHarness` 选项。
 *
 * 优先级合并不在这里：route / generation / retries / sandbox / cwd 由
 * `@new-harness/base` 的 `resolveHarnessOptions()` 一处实现，本文件只把 CLI 的
 * flag 与 `<home>/settings.json` 交给它。`settings.json` 只对 CLI 系入口
 * （`chat` / `run` / `tui`）生效。
 *
 * @module @new-harness/cli/harness-options
 */

import { resolveHarnessOptions } from '@new-harness/base'
import type { HarnessOptions, SessionBudget } from '@new-harness/base'
import type { ResolvedProfile } from '@new-harness/profile'
import type { Settings } from '@new-harness/settings'

/** `chat` 与 `run` 共有的、会进入 harness 选项的 flag。 */
export interface HarnessFlagArgs {
  /** 工具的工作目录。 */
  readonly cwd?: string
  /** harness home；调用方已经解析好。 */
  readonly home?: string
  /** 会话标题。 */
  readonly title?: string
  /** 指定会话 id。 */
  readonly sessionId?: string
  /** 显式 provider。 */
  readonly provider?: string
  /** 显式模型。 */
  readonly model?: string
  /** Agent 模式 id；省略时由 core 按会话头恢复，再缺省 `react`。 */
  readonly mode?: string
  /** 显式推理力度。 */
  readonly reasoningEffort?: string
  /** 显式输出 token 上限。 */
  readonly maxTokens?: number
  /** 显式采样温度。 */
  readonly temperature?: number
  /** 是否恢复最近会话。 */
  readonly resume: boolean
  /** 是否只读。 */
  readonly readOnlyTools: boolean
  /** 是否写 telemetry。 */
  readonly telemetry: boolean
  /** provider 重试次数。 */
  readonly retries?: number
  /** sandbox 实现。 */
  readonly sandbox?: 'windows-low'
  /**
   * 会话级 token 预算；只来自 flag，不参与 profile/settings 的优先级合成。
   *
   * 显式给出时写回会话头；恢复时由会话头提供。
   */
  readonly budget?: SessionBudget
}

/**
 * 合成 CLI 的 harness 选项。
 *
 * 三层交给 `resolveHarnessOptions()`：profile 行、settings、flag；本函数不保留
 * 任何自己的合并规则。
 *
 * @param flags - 解析后的 chat/run 参数。
 * @param home - 已解析的 harness home。
 * @param settings - `<home>/settings.json`。
 * @param resolved - 已解析的 profile。
 * @returns createHarness 的选项。
 */
export function harnessOptionsFromProfile(
  flags: HarnessFlagArgs,
  home: string,
  settings: Settings,
  resolved: ResolvedProfile,
): HarnessOptions {
  const options = resolveHarnessOptions({
    profile: resolved,
    settings,
    explicit: { ...flags, home },
  })
  // 预算没有 profile/settings 层：显式 flag 直接带上，由 createHarness 写回会话头。
  return flags.budget === undefined ? options : { ...options, budget: flags.budget }
}
