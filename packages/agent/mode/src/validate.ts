/**
 * Agent 模式的校验与规范化：单点定义“什么算一个模式”。
 *
 * 校验分三层：形状（字段类型、未知字段）、能力表、组织方式。具体 provider、
 * 模型名、工具名与 skeleton/节点序列都是未知字段，直接拒绝——模式不允许出现
 * 实现或拓扑绑定。组织方式所需的能力没有声明时，由 {@link assertOrganizationCapabilities}
 * 失败关闭；运行期是否真的提供了能力由装配层与 loop 检查。
 *
 * @module @new-harness/mode/validate
 */

import { CAPABILITY_IDS } from './types.ts'
import type {
  AgentMode,
  CapabilityId,
  CapabilityRequirement,
  ModeCapabilities,
  ModeOrganization,
  ModePolicies,
  SequencePhase,
  SimpleOrganizationKind,
} from './types.ts'

/** 模式 id 的形状：小写 kebab-case，与文件名一致。 */
const MODE_ID_PATTERN = /^[a-z][a-z0-9-]*$/

/** {@link normalizeMode} 的选项。 */
export interface NormalizeModeOptions {
  /** 错误消息里的来源（通常是文件路径）；缺省用 `agent mode`。 */
  readonly source?: string
}

/** 校验上下文：来源标签与字段路径。 */
interface Context {
  /** 字段路径，例如 `organization.phases[0]`。 */
  readonly at: string
  /** 错误消息前缀，例如 `modes/react.md: `。 */
  readonly source: string
}

/**
 * 抛出一条带来源与字段路径的错误。
 * @param ctx - 校验上下文。
 * @param message - 具体问题。
 * @returns 永不返回。
 */
function fail(ctx: Context, message: string): never {
  const where = ctx.at === '' ? '' : `${ctx.at} `
  throw new Error(`${ctx.source}: ${where}${message}`)
}

/**
 * 把一个原始值读成非空字符串。
 * @param value - 原始值。
 * @param ctx - 校验上下文。
 * @param field - 字段名。
 * @returns 原字符串。
 */
function readString(value: unknown, ctx: Context, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(ctx, `${field} must be a non-empty string`)
  }
  return value
}

/**
 * 断言只含允许的键。
 * @param value - 对象。
 * @param allowed - 允许的键。
 * @param ctx - 校验上下文。
 */
function assertKeys(value: Record<string, unknown>, allowed: readonly string[], ctx: Context): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(ctx, `unknown field "${key}"; allowed fields are ${allowed.map((entry) => `"${entry}"`).join(', ')}`)
    }
  }
}

/**
 * 校验能力表。
 *
 * 每个键必须是已知能力类型，值是 `{ required: boolean }`；形状不对或出现具体
 * 实现名（例如 `model: "deepseek-chat"`）都直接拒绝。
 * @param value - front matter 里的 `capabilities`。
 * @param ctx - 校验上下文。
 * @returns 冻结的能力表。
 */
function normalizeCapabilities(value: unknown, ctx: Context): ModeCapabilities {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(ctx, 'capabilities must be an object keyed by capability type')
  }
  const record = value as Record<string, unknown>
  const capabilities: Partial<Record<CapabilityId, CapabilityRequirement>> = {}
  for (const [key, raw] of Object.entries(record)) {
    if (!(CAPABILITY_IDS as readonly string[]).includes(key)) {
      fail(ctx, `unknown capability "${key}"; allowed capabilities are ${CAPABILITY_IDS.join(', ')}`)
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      fail(ctx, `capabilities.${key} must be an object with { required }`)
    }
    const requirement = raw as Record<string, unknown>
    assertKeys(requirement, ['required'], ctx)
    if (typeof requirement.required !== 'boolean') {
      fail(ctx, `capabilities.${key}.required must be a boolean`)
    }
    capabilities[key as CapabilityId] = Object.freeze({ required: requirement.required })
  }
  return Object.freeze(capabilities)
}

/**
 * 读一个单次推理/工具循环判别值。
 * @param value - 字符串或 `{ kind }` 对象。
 * @param ctx - 校验上下文。
 * @returns 判别值。
 */
function readSimpleKind(value: unknown, ctx: Context): SimpleOrganizationKind {
  const kind = typeof value === 'string'
    ? value
    : typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>).kind
      : undefined
  if (kind !== 'single' && kind !== 'tool-loop') {
    fail(ctx, 'organization must be "single", "tool-loop", or an object with kind "sequence"')
  }
  return kind
}

/**
 * 校验顺序组织里的一个阶段。
 * @param value - 阶段原始值。
 * @param ctx - 校验上下文。
 * @param seen - 已出现的阶段 id。
 * @returns 冻结的阶段。
 */
function normalizePhase(value: unknown, ctx: Context, seen: Set<string>): SequencePhase {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(ctx, 'phase must be an object with { id, organization }')
  }
  const record = value as Record<string, unknown>
  assertKeys(record, ['id', 'organization'], ctx)
  const id = readString(record.id, ctx, 'phase.id')
  if (seen.has(id)) fail(ctx, `duplicate phase id "${id}"`)
  seen.add(id)
  if (record.organization === undefined) fail(ctx, 'phase.organization is required')
  const kind = readSimpleKind(record.organization, ctx)
  return Object.freeze({ id, organization: Object.freeze({ kind }) })
}

/**
 * 校验组织方式。
 *
 * 顺序组织的阶段只能组合单次推理与工具循环；嵌套顺序在这里没有意义，直接拒绝。
 * @param value - front matter 里的 `organization`。
 * @param ctx - 校验上下文。
 * @returns 冻结的组织方式。
 */
function normalizeOrganization(value: unknown, ctx: Context): ModeOrganization {
  if (value === undefined) fail(ctx, 'organization is required')
  if (typeof value === 'string') {
    return Object.freeze({ kind: readSimpleKind(value, ctx) })
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(ctx, 'organization must be "single", "tool-loop", or an object with kind "sequence"')
  }
  const record = value as Record<string, unknown>
  if (record.kind !== 'sequence') {
    return Object.freeze({ kind: readSimpleKind(record, ctx) })
  }
  assertKeys(record, ['kind', 'phases'], ctx)
  if (!Array.isArray(record.phases) || record.phases.length === 0) {
    fail(ctx, 'sequence organization must list at least one phase in phases')
  }
  const seen = new Set<string>()
  const phases = record.phases.map((phase, index) =>
    normalizePhase(phase, { ...ctx, at: `organization.phases[${index}]` }, seen))
  return Object.freeze({ kind: 'sequence', phases: Object.freeze(phases) })
}

/**
 * 校验默认策略。
 * @param value - front matter 里的 `policies`。
 * @param ctx - 校验上下文。
 * @returns 冻结的策略表；未给时为 undefined。
 */
function normalizePolicies(value: unknown, ctx: Context): ModePolicies | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(ctx, 'policies must be an object')
  }
  const record = value as Record<string, unknown>
  assertKeys(record, ['planning'], ctx)
  if (record.planning !== undefined && typeof record.planning !== 'boolean') {
    fail(ctx, 'policies.planning must be a boolean')
  }
  return Object.freeze({
    ...(record.planning === undefined ? {} : { planning: record.planning }),
  })
}

/**
 * 校验并规范化一个模式对象（不做文件读写）。
 *
 * 来源（文件路径）只进错误消息；文件名的 id 一致性由 store 检查。
 * @param value - 原始对象（front matter 解析结果或调用方构造的对象）。
 * @param options - 来源标签。
 * @returns 冻结、字段完整的模式。
 */
export function normalizeMode(value: unknown, options: NormalizeModeOptions = {}): AgentMode {
  const ctx: Context = { at: '', source: options.source ?? 'agent mode' }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(ctx, 'mode must be an object')
  }
  const record = value as Record<string, unknown>
  assertKeys(record, ['id', 'description', 'prompt', 'capabilities', 'organization', 'policies'], ctx)
  const id = readString(record.id, ctx, 'id')
  if (!MODE_ID_PATTERN.test(id)) {
    fail(ctx, `id "${id}" must be lower-case kebab-case (for example "react")`)
  }
  if (record.description !== undefined) {
    readString(record.description, ctx, 'description')
  }
  if (record.prompt !== undefined) {
    readString(record.prompt, ctx, 'prompt')
  }
  if (record.capabilities === undefined) fail(ctx, 'capabilities is required')
  const capabilities = normalizeCapabilities(record.capabilities, ctx)
  const organization = normalizeOrganization(record.organization, ctx)
  const policies = normalizePolicies(record.policies, ctx)
  return Object.freeze({
    id,
    ...(record.description === undefined ? {} : { description: record.description as string }),
    ...(record.prompt === undefined ? {} : { prompt: record.prompt as string }),
    capabilities,
    organization,
    ...(policies === undefined ? {} : { policies }),
  })
}

/**
 * 列出组织方式直接要求的能力类型。
 *
 * 单次推理要求模型；工具循环要求模型与工具槽位（工具循环本身就是围绕工具槽位
 * 的组织方式，所以槽位必须被声明，哪怕工具列表可以为空）。顺序组织取各阶段
 * 的并集。
 * @param organization - 已规范化的组织方式。
 * @returns 能力类型列表（去重，按声明顺序）。
 */
export function requiredCapabilitiesOf(organization: ModeOrganization): readonly CapabilityId[] {
  const required: CapabilityId[] = []
  const add = (kind: SimpleOrganizationKind): void => {
    if (!required.includes('model')) required.push('model')
    if (kind === 'tool-loop' && !required.includes('tools')) required.push('tools')
  }
  if (organization.kind === 'sequence') {
    for (const phase of organization.phases) {
      add(phase.organization.kind)
    }
  } else {
    add(organization.kind)
  }
  return Object.freeze(required)
}

/**
 * 断言组织方式要求的能力槽位都已声明，并拒绝自相矛盾的能力要求。
 *
 * - 组织要求 `model` / `tools` 槽位时必须声明；缺了就失败关闭（`tool-loop` 没有
 *   `tools` 能力不能跑）。
 * - 单次推理不允许把 `tools` 声明为必需：它不声明工具面，也不执行工具。
 *
 * 这条检查在装配层（启动前）与 loop（每轮读取绑定后）都会跑，因此程序化构造
 * 的绑定同样失败关闭，而不只是模式文件。
 * @param mode - 已规范化的模式。
 * @returns 无返回值；不满足时抛错。
 */
export function assertOrganizationCapabilities(mode: AgentMode): void {
  for (const capability of requiredCapabilitiesOf(mode.organization)) {
    if (mode.capabilities[capability] === undefined) {
      throw new Error(
        `agent mode "${mode.id}" organization requires the "${capability}" capability, but capabilities does not declare it`,
      )
    }
  }
  const singlePhases = mode.organization.kind === 'sequence'
    ? mode.organization.phases.filter((phase) => phase.organization.kind === 'single')
    : mode.organization.kind === 'single'
      ? [mode.organization]
      : []
  if (singlePhases.length > 0 && mode.capabilities.tools?.required === true) {
    throw new Error(
      `agent mode "${mode.id}" has a single organization and cannot require the "tools" capability`,
    )
  }
}
