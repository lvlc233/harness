/**
 * 入口选项的唯一合成点：route / generation / preset / retries / sandbox / cwd 的
 * 优先级只在 `resolveHarnessOptions()` 里实现一次。
 *
 * 三个来源，从低到高：profile 的 `rows`（能力行）、`settings.json`、入口显式输入
 * （CLI flag、Web host options、SDK/headless 的 `HarnessOptions`）。`settings` 是
 * 可选层：只有 CLI 系入口（`chat` / `run` / `tui`）会传，Web 与 SDK/headless 不读
 * `settings.json`，传 undefined 即跳过这一层。
 *
 * `preset` 是同一组字段内部的规则而不是新一层：preset 在场时 profile 的 `route`
 * 行让位（由 preset 决定模型），显式 route（provider/model）仍然压过 preset。
 * `llm.json` 的 provider 默认与模型元数据默认在 `ctx.llm.prepareCall()` 里合并，
 * 不在本模块展开。
 *
 * @module @new-harness/base/options
 */

import { DEFAULT_ROUTE } from '@new-harness/bundle-core'
import type { HarnessOptions } from '@new-harness/bundle-core'
import type { LlmCallControls } from '@new-harness/llm'
import { rowsToOptions } from '@new-harness/profile'
import type { ProfileGeneration, ProfileOptions, ProfileRoute, ResolvedProfile } from '@new-harness/profile'
import type { SessionBudget } from '@new-harness/session-persistence'
import { readOnlyToolsPolicy } from '@new-harness/tool-policy'

/**
 * `settings.json` 里参与组装的字段。
 *
 * 只声明组装用到的四个键，宿主设置包多出来的键不影响这里。只有 CLI 系入口
 * （`chat` / `run` / `tui`）会把它交给 {@link resolveHarnessOptions}；Web 与
 * SDK/headless 不读 `settings.json`，这一层直接缺席。
 */
export interface HarnessSettingsLayer {
  /** 用户默认 provider。 */
  readonly provider?: string
  /** 用户默认模型。 */
  readonly model?: string
  /** 用户默认 preset。 */
  readonly preset?: string
  /** 用户默认工作目录。 */
  readonly cwd?: string
}

/**
 * 入口解析出的显式输入；优先级最高的一层。
 *
 * CLI 把 flag 填进来，Web 把 host options 填进来，SDK/headless 把调用方传的
 * `HarnessOptions` 填进来——三者语义相同，不再各写一套合并。
 */
export interface HarnessExplicitLayer {
  /** 显式 provider。 */
  readonly provider?: string
  /** 显式模型。 */
  readonly model?: string
  /** 显式 preset。 */
  readonly preset?: string
  /** 显式工作目录。 */
  readonly cwd?: string
  /** 显式推理力度。 */
  readonly reasoningEffort?: string
  /** 显式输出 token 上限。 */
  readonly maxTokens?: number
  /** 显式采样温度。 */
  readonly temperature?: number
  /** 显式停止序列。 */
  readonly stop?: readonly string[]
  /** 显式重试次数。 */
  readonly retries?: number
  /** 显式 sandbox 实现。 */
  readonly sandbox?: boolean | 'windows-low'
  /** 只读工具；为真时合成只读工具守卫。 */
  readonly readOnlyTools?: boolean
  /** 是否写本地遥测。 */
  readonly telemetry?: boolean
  /** 会话标题。 */
  readonly title?: string
  /** 会话 id。 */
  readonly sessionId?: string
  /** 是否恢复最近会话。 */
  readonly resume?: boolean
  /** harness home。 */
  readonly home?: string
  /**
   * 会话级 token 预算；没有配置面其它层，只来自入口显式输入。
   *
   * 不是优先级合成的字段：设置后随会话头持久化，恢复时由会话头提供。
   */
  readonly budget?: SessionBudget
}

/** {@link resolveHarnessOptions} 的输入。 */
export interface HarnessAssemblyInput {
  /** 已解析的 profile；决定能力行与默认 route/generation。 */
  readonly profile?: ResolvedProfile
  /** `settings.json` 这一层；只有 CLI 系入口传。 */
  readonly settings?: HarnessSettingsLayer
  /** 入口显式输入；最高一层。 */
  readonly explicit?: HarnessExplicitLayer
}

/**
 * 解析最终路由。
 *
 * 显式 provider/model 一定生效，缺的一侧回落到 profile 或 createHarness 缺省。
 * 没有显式值时，只有非缺省的 profile route 才传下去：传一个等于缺省的 route
 * 会让 createHarness 跳过 preset 自带的 provider/model。preset 在场时 profile
 * route 让位，由 preset 决定模型。
 *
 * @param provider - 显式 provider。
 * @param model - 显式模型。
 * @param preset - 最终 preset 名。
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
 * `stop` 没有 CLI flag，通常只来自 profile；Web 的 host options 也可以带。
 *
 * @param explicit - 显式输入。
 * @param profileGeneration - profile route 行声明的默认值。
 * @returns 要传给 createHarness 的 generation；全空时为 undefined。
 */
function resolveGeneration(
  explicit: HarnessExplicitLayer,
  profileGeneration: ProfileGeneration | undefined,
): LlmCallControls | undefined {
  const reasoningEffort = explicit.reasoningEffort ?? profileGeneration?.reasoningEffort
  const maxTokens = explicit.maxTokens ?? profileGeneration?.maxTokens
  const temperature = explicit.temperature ?? profileGeneration?.temperature
  const stop = explicit.stop ?? profileGeneration?.stop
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
 * 把 `HarnessOptions` 折成显式层。
 *
 * 给 `assembleHarnessOptions()` 用：调用方拿到的选项是 `HarnessOptions` 形状，
 * 要先折成显式层才能和 profile 一起合成。只映射参与优先级合成的字段，其余字段
 * （approve / ask / search / guard / llmFactory / 能力开关）由调用方自己保留。
 *
 * @param options - 调用方持有的 harness 选项。
 * @returns 显式层；没有可映射字段时为空对象。
 */
function harnessExplicit(options: HarnessOptions): HarnessExplicitLayer {
  const generation = options.generation
  return {
    ...(options.route?.provider === undefined ? {} : { provider: options.route.provider }),
    ...(options.route?.model === undefined ? {} : { model: options.route.model }),
    ...(options.preset === undefined ? {} : { preset: options.preset }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(generation?.reasoningEffort === undefined ? {} : { reasoningEffort: generation.reasoningEffort }),
    ...(generation?.maxTokens === undefined ? {} : { maxTokens: generation.maxTokens }),
    ...(generation?.temperature === undefined ? {} : { temperature: generation.temperature }),
    ...(generation?.stop === undefined ? {} : { stop: generation.stop }),
    ...(options.retries === undefined ? {} : { retries: options.retries }),
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
    ...(options.telemetry === true ? { telemetry: true } : {}),
    ...(options.title === undefined ? {} : { title: options.title }),
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.resume === true ? { resume: true } : {}),
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.budget === undefined ? {} : { budget: options.budget }),
  }
}

/**
 * 按 profile 行 → settings → 显式输入的顺序合成 `createHarness` 选项。
 *
 * 所有入口都调它，包括 `createHarness({ profile })` 自己：profile 的 `rows`
 * 不再被静默忽略。`settings` 缺席时（Web、SDK、headless）只是少一层，语义不变。
 *
 * @param input - profile、settings 与显式输入。
 * @returns 交给 `createHarness` 的选项。
 */
export function resolveHarnessOptions(input: HarnessAssemblyInput = {}): HarnessOptions {
  const capabilities: ProfileOptions = input.profile === undefined ? {} : rowsToOptions(input.profile.rows)
  const {
    route: profileRoute,
    generation: profileGeneration,
    preset: profilePreset,
    ...capabilityOptions
  } = capabilities
  const settings = input.settings
  const explicit = input.explicit ?? {}
  const preset = explicit.preset ?? settings?.preset ?? profilePreset
  const route = resolveRoute(
    explicit.provider ?? settings?.provider,
    explicit.model ?? settings?.model,
    preset,
    profileRoute,
  )
  const generation = resolveGeneration(explicit, profileGeneration)
  const cwd = explicit.cwd ?? settings?.cwd
  const retries = explicit.retries ?? capabilityOptions.retries
  const sandbox = explicit.sandbox ?? capabilityOptions.sandbox
  return {
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    ...capabilityOptions,
    ...(route === undefined ? {} : { route }),
    ...(generation === undefined ? {} : { generation }),
    ...(preset === undefined ? {} : { preset }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(explicit.home === undefined ? {} : { home: explicit.home }),
    ...(retries === undefined ? {} : { retries }),
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(explicit.telemetry === true ? { telemetry: true } : {}),
    ...(explicit.title === undefined ? {} : { title: explicit.title }),
    ...(explicit.sessionId === undefined ? {} : { sessionId: explicit.sessionId }),
    ...(explicit.resume === true ? { resume: true } : {}),
    ...(explicit.budget === undefined ? {} : { budget: explicit.budget }),
    ...(explicit.readOnlyTools === true ? { guard: readOnlyToolsPolicy() } : {}),
  }
}

/** `resolveHarnessOptions()` 自己拥有、不再从原始选项覆盖的键。 */
const RESOLVED_KEYS: ReadonlySet<string> = new Set([
  'route',
  'generation',
  'preset',
  'cwd',
  'retries',
  'sandbox',
  'home',
  'budget',
])

/**
 * 把一份 `HarnessOptions` 按 `resolveHarnessOptions()` 重新合成一遍。
 *
 * `createHarness(options)` 与 `composeHarness(ctx, options)` 用它：调用方传进来
 * 的选项既可能是已经解析过的入口结果，也可能只有 `{ profile }`。前者幂等
 * （重算得到同一份值），后者补上 profile 行的能力开关与 route/generation。
 *
 * `route` / `generation` / `preset` / `cwd` / `retries` / `sandbox` / `home` 由
 * {@link resolveHarnessOptions} 负责（显式层 → profile 的逐字段回落），不在这里
 * 用原始值覆盖，否则 `generation` 只写一个字段时会把 profile 的其余字段盖掉。
 * 其余键（approve / ask / search / guard / llmFactory / 能力开关）原样保留。
 *
 * @param options - 调用方传入的 harness 选项。
 * @returns 重新合成后的选项。
 */
export function assembleHarnessOptions(options: HarnessOptions = {}): HarnessOptions {
  const assembled = resolveHarnessOptions({
    ...(options.profile === undefined ? {} : { profile: options.profile }),
    explicit: harnessExplicit(options),
  })
  const defined: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined || RESOLVED_KEYS.has(key)) continue
    defined[key] = value
  }
  return { ...assembled, ...defined } as unknown as HarnessOptions
}
