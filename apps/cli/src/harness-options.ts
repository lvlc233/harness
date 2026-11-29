/**
 * 把 profile 解析结果、宿主设置与显式 flag 合成 `createHarness` 的选项。
 *
 * 优先级：显式 flag > `<home>/settings.json` > profile 行 > createHarness 缺省。
 * 生成参数（`reasoningEffort` / `maxTokens` / `temperature` / `stop`）只有两段
 * 配置面：显式 flag > profile 的 route 行；`stop` 没有 flag，只来自 profile。
 * 再往下的 llm.json provider 默认与模型元数据默认由 `ctx.llm.prepareCall()` 在
 * 每次调用时合并，不在入口展开。
 * 除了把行映射成能力选项，还要把整个 {@link ResolvedProfile} 原样传下去——
 * `bundles` / `compose` 是组装期输入，不能从选项里反推。
 *
 * @module @new-harness/cli/harness-options
 */

import { DEFAULT_ROUTE } from '@new-harness/base'
import type { HarnessOptions } from '@new-harness/base'
import { rowsToOptions } from '@new-harness/profile'
import type { ProfileGeneration, ProfileRoute, ResolvedProfile } from '@new-harness/profile'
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
  /** 显式推理力度。 */
  readonly reasoningEffort?: string
  /** 显式输出 token 上限。 */
  readonly maxTokens?: number
  /** 显式采样温度。 */
  readonly temperature?: number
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
 * 合并显式生成参数与 profile route 行声明的默认值。
 *
 * 每个字段单独回落：只给 `--max-tokens` 时，profile 的力度与温度仍然生效。
 * `stop` 没有 CLI flag，只可能来自 profile；它随其余字段一起透传。
 * 两者都没有的字段不出现，交给 `prepareCall()` 的 provider / 模型两层默认。
 * @param flags - 显式 flag。
 * @param profileGeneration - profile route 行声明的生成参数。
 * @returns 要传给 createHarness 的 generation；全空时为 undefined。
 */
function resolveGeneration(
  flags: HarnessFlagArgs,
  profileGeneration: ProfileGeneration | undefined,
): HarnessOptions['generation'] {
  const reasoningEffort = flags.reasoningEffort ?? profileGeneration?.reasoningEffort
  const maxTokens = flags.maxTokens ?? profileGeneration?.maxTokens
  const temperature = flags.temperature ?? profileGeneration?.temperature
  const stop = profileGeneration?.stop
  if (
    reasoningEffort === undefined
    && maxTokens === undefined
    && temperature === undefined
    && stop === undefined
  ) {
    return undefined
  }
  return {
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(stop === undefined ? {} : { stop }),
  }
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
  // route 与 generation 单独算：直接展开 profile 会把它们一并带上，显式 preset
  // 就压不过 route 行，显式 flag 也压不过 generation。
  const { route: profileRoute, generation: profileGeneration, ...profileCapabilities } = profile
  const route = resolveRoute(
    flags.provider ?? settings.provider,
    flags.model ?? settings.model,
    preset,
    profileRoute,
  )
  const generation = resolveGeneration(flags, profileGeneration)
  return {
    profile: resolved,
    ...profileCapabilities,
    ...(route === undefined ? {} : { route }),
    ...(generation === undefined ? {} : { generation }),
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
