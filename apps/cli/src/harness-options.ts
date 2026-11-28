/**
 * 把 profile 解析结果、宿主设置与显式 flag 合成 `createHarness` 的选项。
 *
 * 优先级：显式 flag > `<home>/settings.json` > profile 行 > createHarness 缺省。
 * 除了把行映射成能力选项，还要把整个 {@link ResolvedProfile} 原样传下去——
 * `bundles` / `compose` 是组装期输入，不能从选项里反推。
 *
 * @module @new-harness/cli/harness-options
 */

import { DEFAULT_ROUTE } from '@new-harness/base'
import type { HarnessOptions } from '@new-harness/base'
import { rowsToOptions } from '@new-harness/profile'
import type { ProfileRoute, ResolvedProfile } from '@new-harness/profile'
import type { Settings } from '@new-harness/settings'
import { readOnlyToolPolicy } from '@new-harness/tool-policy'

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
  /** 显式 preset。 */
  readonly preset?: string
  /** 是否恢复最近会话。 */
  readonly resume: boolean
  /** 是否只读。 */
  readonly readOnly: boolean
  /** 是否写 telemetry。 */
  readonly telemetry: boolean
  /** provider 重试次数。 */
  readonly retries?: number
  /** sandbox 实现。 */
  readonly sandbox?: 'windows-low'
}

/**
 * 解析最终路由。
 *
 * 显式 provider/model 一定生效，缺的一侧回落到 profile 或 createHarness 缺省。
 * 没有显式值时，只有非缺省的 profile route 才传下去：传一个等于缺省的 route
 * 会让 createHarness 跳过 preset 自带的 provider/model。显式 preset 在场时
 * profile route 让位，由 preset 决定模型。
 *
 * @param provider - 显式 provider。
 * @param model - 显式模型。
 * @param preset - 最终 preset 名；有值时说明用户显式选了模式。
 * @param profileRoute - profile 的 route 行。
 * @returns 要传给 createHarness 的 route；交给缺省时为 undefined。
 */
function resolveRoute(
  provider: string | undefined,
  model: string | undefined,
  preset: string | undefined,
  profileRoute: ProfileRoute | undefined,
): HarnessOptions['route'] {
  if (provider !== undefined || model !== undefined) {
    return {
      provider: provider ?? profileRoute?.provider ?? DEFAULT_ROUTE.provider,
      model: model ?? profileRoute?.model ?? DEFAULT_ROUTE.model,
    }
  }
  if (preset !== undefined || profileRoute === undefined) return undefined
  if (
    profileRoute.provider === DEFAULT_ROUTE.provider
    && profileRoute.model === DEFAULT_ROUTE.model
  ) {
    return undefined
  }
  return { provider: profileRoute.provider, model: profileRoute.model }
}

/**
 * 合成 CLI 的 harness 选项。
 * @param flags - 解析后的 chat/run 参数。
 * @param home - 已解析的 harness home。
 * @param settings - `<home>/settings.json`。
 * @param resolved - 已解析的 profile：行映射成能力选项，整体作为 `profile` 传下去。
 * @returns createHarness 的选项；profile 是底，后写的字段覆盖它。
 */
export function harnessOptionsFromProfile(
  flags: HarnessFlagArgs,
  home: string,
  settings: Settings,
  resolved: ResolvedProfile,
): HarnessOptions {
  const profile = rowsToOptions(resolved.rows)
  const cwd = flags.cwd ?? settings.cwd
  const preset = flags.preset ?? settings.preset ?? profile.preset
  // route 单独算：直接展开 profile 会把它的 route 一并带上，显式 preset 就压不过它。
  const { route: profileRoute, ...profileCapabilities } = profile
  const route = resolveRoute(
    flags.provider ?? settings.provider,
    flags.model ?? settings.model,
    preset,
    profileRoute,
  )
  return {
    profile: resolved,
    ...profileCapabilities,
    ...(route === undefined ? {} : { route }),
    ...(cwd === undefined ? {} : { cwd }),
    home,
    ...(preset === undefined ? {} : { preset }),
    ...(flags.title === undefined ? {} : { title: flags.title }),
    ...(flags.sessionId === undefined ? {} : { sessionId: flags.sessionId }),
    ...(flags.resume ? { resume: true } : {}),
    ...(flags.retries === undefined ? {} : { retries: flags.retries }),
    ...(flags.sandbox === undefined ? {} : { sandbox: flags.sandbox }),
    ...(flags.telemetry ? { telemetry: true } : {}),
    ...(flags.readOnly ? { guard: readOnlyToolPolicy() } : {}),
  }
}
