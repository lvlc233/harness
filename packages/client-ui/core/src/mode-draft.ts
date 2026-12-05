/**
 * 模式契约的结构化编辑模型：把 `<home>/modes/<id>.md` 的 front matter 与正文
 * 拆成可编辑草稿，提供解析、序列化与本地结构检查。
 *
 * 这一层不碰 DOM、不调网络：设置面板把草稿序列化成完整文件，交给
 * `POST /api/modes/validate` 与 `POST /api/modes`。服务端校验才是权威；
 * {@link analyzeModeDraft} 只做同一组规则的前置检查，避免明显错误也发请求。
 *
 * 模式只回答三件事：需要哪些能力类型、这些能力按什么方式组织、默认受什么策略
 * 约束。草稿里没有节点、边、图或具体模型/工具名。
 *
 * @module @new-harness/client-ui-core/mode-draft
 */

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { MODE_CAPABILITY_IDS } from './types.ts'
import type {
  ModeCapabilityId,
  ModeCapabilities,
  ModeContract,
  ModeIssue,
  ModeOrganization,
  SimpleModeOrganizationKind,
} from './types.ts'

/**
 * 一项能力在草稿里的需求：未声明、声明为可选、声明为必需。
 *
 * 键是否存在与是否必需是两件事：`optional` 序列化成 `{ required: false }`。
 */
export type ModeCapabilityDemand = 'absent' | 'optional' | 'required'

/** 顺序组织里的一个阶段草稿。 */
export interface ModePhaseDraft {
  /** 阶段 id；同一模式内唯一。 */
  readonly id: string
  /** 阶段自己的组织方式。 */
  readonly organization: SimpleModeOrganizationKind
}

/** 组织方式草稿；`sequence` 时读 `phases`，其余忽略。 */
export interface ModeOrganizationDraft {
  /** 组织方式判别值。 */
  readonly kind: 'single' | 'tool-loop' | 'sequence'
  /** 顺序组织的阶段；简单组织为空数组。 */
  readonly phases: readonly ModePhaseDraft[]
}

/** 编辑中的一份模式。 */
export interface ModeDraft {
  /** 模式 id；新建时为空串，保存前必须填。 */
  readonly id: string
  /** 一句话说明；空串表示不写。 */
  readonly description: string
  /** 追加到系统提示词的正文；空串表示不写。 */
  readonly prompt: string
  /** 八种能力类型各自的需求。 */
  readonly capabilities: Readonly<Record<ModeCapabilityId, ModeCapabilityDemand>>
  /** 组织方式。 */
  readonly organization: ModeOrganizationDraft
  /** 新会话默认是否进入计划。 */
  readonly planning: boolean
}

/** 本地结构检查的结果。 */
export interface ModeAnalysis {
  /** 全部问题，按字段顺序。 */
  readonly issues: readonly ModeIssue[]
  /** 没有 error 级问题时为 true，可以发给服务端校验。 */
  readonly ok: boolean
}

/** 模式 id 的形状：小写 kebab-case，与文件名一致。 */
const MODE_ID_PATTERN = /^[a-z][a-z0-9-]*$/

/** front matter 分隔线。 */
const DELIMITER = '---'

/** 已知内置模式 id；服务端没报告 `builtin` 时据此判断只读。 */
export const BUILTIN_MODE_IDS: readonly string[] = Object.freeze(['chat', 'plan-execute', 'react'])

/**
 * 判断一个 id 是否属于内置模式。
 * @param id - 模式 id。
 * @returns 是内置 id 时为 true。
 */
export function isBuiltinModeId(id: string): boolean {
  return BUILTIN_MODE_IDS.includes(id)
}

/**
 * 造一份新的模式草稿：单次推理、模型必需，其余能力未声明。
 * @param id - 模式 id；新建时留空。
 * @returns 草稿。
 */
export function blankModeDraft(id = ''): ModeDraft {
  const capabilities = Object.fromEntries(
    MODE_CAPABILITY_IDS.map((capability) => [capability, 'absent']),
  ) as Record<ModeCapabilityId, ModeCapabilityDemand>
  capabilities.model = 'required'
  return {
    id,
    description: '',
    prompt: '',
    capabilities,
    organization: { kind: 'single', phases: [] },
    planning: false,
  }
}

/**
 * 把服务端返回的模式本体读成草稿。
 * @param mode - 模式本体。
 * @returns 草稿。
 */
export function draftFromContract(mode: ModeContract): ModeDraft {
  const capabilities = Object.fromEntries(
    MODE_CAPABILITY_IDS.map((capability) => {
      const requirement = mode.capabilities[capability]
      return [capability, requirement === undefined ? 'absent' : requirement.required ? 'required' : 'optional']
    }),
  ) as Record<ModeCapabilityId, ModeCapabilityDemand>
  const organization: ModeOrganizationDraft = mode.organization.kind === 'sequence'
    ? {
      kind: 'sequence',
      phases: mode.organization.phases.map((phase) => ({
        id: phase.id,
        organization: phase.organization.kind,
      })),
    }
    : { kind: mode.organization.kind, phases: [] }
  return {
    id: mode.id,
    description: mode.description ?? '',
    prompt: mode.prompt ?? '',
    capabilities,
    organization,
    planning: mode.policies?.planning === true,
  }
}

/**
 * 把草稿组织方式读成 wire 形状。
 * @param organization - 组织方式草稿。
 * @returns 模式组织方式。
 */
function contractOrganization(organization: ModeOrganizationDraft): ModeOrganization {
  if (organization.kind !== 'sequence') return { kind: organization.kind }
  return {
    kind: 'sequence',
    phases: organization.phases.map((phase) => ({
      id: phase.id,
      organization: { kind: phase.organization },
    })),
  }
}

/**
 * 把草稿序列化成模式文件全文。
 *
 * 键顺序固定、能力按 {@link MODE_CAPABILITY_IDS} 顺序写，所以同一份草稿每次得到
 * 同一段文本。正文为空时不写正文段。
 * @param draft - 草稿。
 * @returns 文件全文，以换行结尾。
 */
export function serializeModeDraft(draft: ModeDraft): string {
  const capabilities: Record<string, { required: boolean }> = {}
  for (const id of MODE_CAPABILITY_IDS) {
    const demand = draft.capabilities[id]
    if (demand !== 'absent') capabilities[id] = { required: demand === 'required' }
  }
  const front: Record<string, unknown> = {
    id: draft.id,
    ...(draft.description.trim() === '' ? {} : { description: draft.description }),
    capabilities,
    organization: contractOrganization(draft.organization),
    ...(draft.planning ? { policies: { planning: true } } : {}),
  }
  const header = stringifyYaml(front, { lineWidth: 0 }).trimEnd()
  const prompt = draft.prompt.trim()
  const body = prompt === '' ? '' : `\n\n${draft.prompt.trimEnd()}`
  return `${DELIMITER}\n${header}\n${DELIMITER}${body}\n`
}

/**
 * 判断值是否为非数组的普通对象。
 * @param value - 待判断的值。
 * @returns 是普通对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 解析错误；与普通 Error 同形，仅为可读性单独命名。
 * @param message - 具体问题。
 * @returns 永不返回。
 */
function fail(message: string): never {
  throw new Error(message)
}

/**
 * 断言对象只含允许的键。
 * @param value - 对象。
 * @param allowed - 允许的键。
 * @param at - 字段路径。
 */
function assertKeys(value: Record<string, unknown>, allowed: readonly string[], at: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${at}${key} 是未知字段`)
  }
}

/**
 * 读一个简单组织方式判别值。
 * @param value - 字符串或 `{ kind }`。
 * @param at - 字段路径。
 * @returns 判别值。
 */
function readSimpleKind(value: unknown, at: string): SimpleModeOrganizationKind {
  const kind = typeof value === 'string'
    ? value
    : isRecord(value) ? value.kind : undefined
  if (kind !== 'single' && kind !== 'tool-loop') {
    fail(`${at} 必须是 single 或 tool-loop`)
  }
  return kind
}

/**
 * 读能力表。
 * @param value - front matter 里的 capabilities。
 * @returns 八种能力各自的需求。
 */
function readCapabilities(value: unknown): Record<ModeCapabilityId, ModeCapabilityDemand> {
  if (!isRecord(value)) fail('capabilities 必须是按能力类型分组对象')
  const capabilities = Object.fromEntries(
    MODE_CAPABILITY_IDS.map((capability) => [capability, 'absent']),
  ) as Record<ModeCapabilityId, ModeCapabilityDemand>
  for (const [key, raw] of Object.entries(value)) {
    if (!(MODE_CAPABILITY_IDS as readonly string[]).includes(key)) {
      fail(`capabilities.${key} 是未知能力类型`)
    }
    if (!isRecord(raw)) fail(`capabilities.${key} 必须是 { required: boolean }`)
    assertKeys(raw, ['required'], `capabilities.${key}.`)
    if (typeof raw.required !== 'boolean') fail(`capabilities.${key}.required 必须是布尔值`)
    capabilities[key as ModeCapabilityId] = raw.required ? 'required' : 'optional'
  }
  return capabilities
}

/**
 * 读组织方式。
 * @param value - front matter 里的 organization。
 * @returns 组织方式草稿。
 */
function readOrganization(value: unknown): ModeOrganizationDraft {
  if (value === undefined) fail('organization 是必填字段')
  if (typeof value === 'string') {
    return { kind: readSimpleKind(value, 'organization'), phases: [] }
  }
  if (!isRecord(value)) fail('organization 必须是 single、tool-loop 或 { kind: sequence, phases }')
  if (value.kind !== 'sequence') {
    assertKeys(value, ['kind'], 'organization.')
    return { kind: readSimpleKind(value, 'organization'), phases: [] }
  }
  assertKeys(value, ['kind', 'phases'], 'organization.')
  if (!Array.isArray(value.phases) || value.phases.length === 0) {
    fail('organization.phases 至少要有一个阶段')
  }
  const seen = new Set<string>()
  const phases = value.phases.map((raw, index) => {
    const at = `organization.phases[${index}]`
    if (!isRecord(raw)) fail(`${at} 必须是 { id, organization }`)
    assertKeys(raw, ['id', 'organization'], `${at}.`)
    if (typeof raw.id !== 'string' || raw.id.trim() === '') fail(`${at}.id 必须是非空字符串`)
    if (seen.has(raw.id)) fail(`${at}.id "${raw.id}" 重复`)
    seen.add(raw.id)
    if (raw.organization === undefined) fail(`${at}.organization 是必填字段`)
    return { id: raw.id, organization: readSimpleKind(raw.organization, `${at}.organization`) }
  })
  return { kind: 'sequence', phases }
}

/**
 * 读默认策略。
 * @param value - front matter 里的 policies。
 * @returns 是否默认进入计划。
 */
function readPlanning(value: unknown): boolean {
  if (value === undefined) return false
  if (!isRecord(value)) fail('policies 必须是对象')
  assertKeys(value, ['planning'], 'policies.')
  if (value.planning !== undefined && typeof value.planning !== 'boolean') {
    fail('policies.planning 必须是布尔值')
  }
  return value.planning === true
}

/**
 * 把模式文件全文解析成草稿；未知字段与坏形状直接抛错。
 * @param text - 文件全文。
 * @returns 草稿。
 */
export function parseModeDraft(text: string): ModeDraft {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines[0]?.trim() !== DELIMITER) fail(`模式文件必须以 ${DELIMITER} 的 front matter 开头`)
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === DELIMITER)
  if (end < 0) fail(`front matter 没有用 ${DELIMITER} 闭合`)
  const header = lines.slice(1, end).join('\n')
  const body = lines.slice(end + 1).join('\n').trim()

  let parsed: unknown
  try {
    parsed = parseYaml(header)
  } catch (error) {
    fail(`front matter YAML 不合法：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(parsed)) fail('front matter 必须是 YAML mapping')
  if ('prompt' in parsed) fail('prompt 属于正文，不能写在 front matter 里')
  assertKeys(parsed, ['id', 'description', 'capabilities', 'organization', 'policies'], '')
  if (typeof parsed.id !== 'string' || parsed.id.trim() === '') fail('id 必须是非空字符串')
  if (!MODE_ID_PATTERN.test(parsed.id)) fail(`id "${parsed.id}" 必须是小写 kebab-case`)
  if (parsed.description !== undefined) {
    if (typeof parsed.description !== 'string' || parsed.description.trim() === '') {
      fail('description 必须是非空字符串')
    }
  }
  return {
    id: parsed.id,
    description: typeof parsed.description === 'string' ? parsed.description : '',
    prompt: body,
    capabilities: readCapabilities(parsed.capabilities),
    organization: readOrganization(parsed.organization),
    planning: readPlanning(parsed.policies),
  }
}

/**
 * 列出组织方式直接要求声明的能力类型。
 * @param organization - 组织方式草稿。
 * @returns 能力类型（去重）。
 */
export function requiredCapabilitiesOf(organization: ModeOrganizationDraft): readonly ModeCapabilityId[] {
  const required: ModeCapabilityId[] = ['model']
  const add = (kind: SimpleModeOrganizationKind): void => {
    if (kind === 'tool-loop' && !required.includes('tools')) required.push('tools')
  }
  if (organization.kind === 'sequence') {
    for (const phase of organization.phases) add(phase.organization)
  } else {
    add(organization.kind)
  }
  return required
}

/**
 * 本地结构检查：镜像服务端的形状、能力表与组织方式规则。
 *
 * 这里只拦明显错误；能力是否真的可用、id 是否与文件名一致等由服务端决定。
 * @param draft - 草稿。
 * @returns 问题列表与是否可提交。
 */
export function analyzeModeDraft(draft: ModeDraft): ModeAnalysis {
  const issues: ModeIssue[] = []
  const report = (field: string, message: string): void => {
    issues.push({ field, message })
  }

  if (draft.id.trim() === '') report('id', 'id 必填')
  else if (!MODE_ID_PATTERN.test(draft.id)) report('id', 'id 必须是小写 kebab-case')

  if (draft.description.trim() === '' && draft.description !== '') {
    report('description', '说明不能只有空白')
  }

  if (draft.organization.kind === 'sequence') {
    if (draft.organization.phases.length === 0) {
      report('organization.phases', '顺序组织至少要有一个阶段')
    }
    const seen = new Set<string>()
    draft.organization.phases.forEach((phase, index) => {
      const at = `organization.phases[${index}]`
      if (phase.id.trim() === '') report(`${at}.id`, '阶段 id 必填')
      else if (seen.has(phase.id)) report(`${at}.id`, `阶段 id "${phase.id}" 重复`)
      seen.add(phase.id)
    })
  }

  for (const capability of requiredCapabilitiesOf(draft.organization)) {
    if (draft.capabilities[capability] === 'absent') {
      report(`capabilities.${capability}`, `组织方式要求声明 ${capability} 能力`)
    }
  }

  const hasSingle = draft.organization.kind === 'single' ||
    (draft.organization.kind === 'sequence' &&
      draft.organization.phases.some((phase) => phase.organization === 'single'))
  if (hasSingle && draft.capabilities.tools === 'required') {
    report('capabilities.tools', '包含单次推理的组织不能把 tools 声明为必需')
  }

  return { issues, ok: issues.length === 0 }
}

/**
 * 改 id。
 * @param draft - 草稿。
 * @param id - 新 id。
 * @returns 新草稿。
 */
export function setModeId(draft: ModeDraft, id: string): ModeDraft {
  return { ...draft, id }
}

/**
 * 改说明。
 * @param draft - 草稿。
 * @param description - 新说明。
 * @returns 新草稿。
 */
export function setModeDescription(draft: ModeDraft, description: string): ModeDraft {
  return { ...draft, description }
}

/**
 * 改正文提示词。
 * @param draft - 草稿。
 * @param prompt - 新正文。
 * @returns 新草稿。
 */
export function setModePrompt(draft: ModeDraft, prompt: string): ModeDraft {
  return { ...draft, prompt }
}

/**
 * 改一项能力的需求。
 * @param draft - 草稿。
 * @param capability - 能力类型。
 * @param demand - 新需求。
 * @returns 新草稿。
 */
export function setCapabilityDemand(
  draft: ModeDraft,
  capability: ModeCapabilityId,
  demand: ModeCapabilityDemand,
): ModeDraft {
  return { ...draft, capabilities: { ...draft.capabilities, [capability]: demand } }
}

/**
 * 确保某个能力至少被声明；组织方式切换时用。
 * @param capabilities - 能力表。
 * @param capability - 能力类型。
 * @param demand - 缺省时写入的需求。
 * @returns 能力表。
 */
function ensureDemand(
  capabilities: Readonly<Record<ModeCapabilityId, ModeCapabilityDemand>>,
  capability: ModeCapabilityId,
  demand: ModeCapabilityDemand,
): Record<ModeCapabilityId, ModeCapabilityDemand> {
  if (capabilities[capability] !== 'absent') return { ...capabilities }
  return { ...capabilities, [capability]: demand }
}

/**
 * 切换组织方式；切到 `sequence` 时给出一份可编辑的两阶段默认值。
 * @param draft - 草稿。
 * @param kind - 目标组织方式。
 * @returns 新草稿。
 */
export function setOrganizationKind(draft: ModeDraft, kind: 'single' | 'tool-loop' | 'sequence'): ModeDraft {
  if (kind === 'sequence') {
    const phases = draft.organization.kind === 'sequence' && draft.organization.phases.length > 0
      ? draft.organization.phases
      : [
        { id: 'plan', organization: 'single' as const },
        { id: 'execute', organization: 'tool-loop' as const },
      ]
    return {
      ...draft,
      capabilities: ensureDemand(ensureDemand(draft.capabilities, 'model', 'required'), 'tools', 'optional'),
      organization: { kind, phases },
    }
  }
  const capabilities = kind === 'tool-loop'
    ? ensureDemand(draft.capabilities, 'tools', 'optional')
    : { ...draft.capabilities }
  return { ...draft, capabilities, organization: { kind, phases: [] } }
}

/**
 * 加一个阶段。
 * @param draft - 草稿。
 * @returns 新草稿。
 */
export function addPhase(draft: ModeDraft): ModeDraft {
  if (draft.organization.kind !== 'sequence') return draft
  const used = new Set(draft.organization.phases.map((phase) => phase.id))
  let index = draft.organization.phases.length + 1
  while (used.has(`phase-${index}`)) index += 1
  return {
    ...draft,
    organization: {
      kind: 'sequence',
      phases: [...draft.organization.phases, { id: `phase-${index}`, organization: 'single' }],
    },
  }
}

/**
 * 删除一个阶段。
 * @param draft - 草稿。
 * @param index - 阶段下标。
 * @returns 新草稿。
 */
export function removePhase(draft: ModeDraft, index: number): ModeDraft {
  if (draft.organization.kind !== 'sequence') return draft
  if (index < 0 || index >= draft.organization.phases.length) return draft
  return {
    ...draft,
    organization: {
      kind: 'sequence',
      phases: draft.organization.phases.filter((_phase, at) => at !== index),
    },
  }
}

/**
 * 改一个阶段的 id。
 * @param draft - 草稿。
 * @param index - 阶段下标。
 * @param id - 新 id。
 * @returns 新草稿。
 */
export function updatePhaseId(draft: ModeDraft, index: number, id: string): ModeDraft {
  if (draft.organization.kind !== 'sequence') return draft
  return {
    ...draft,
    organization: {
      kind: 'sequence',
      phases: draft.organization.phases.map((phase, at) => at === index ? { ...phase, id } : phase),
    },
  }
}

/**
 * 改一个阶段的组织方式；切到工具循环时确保 tools 已声明。
 * @param draft - 草稿。
 * @param index - 阶段下标。
 * @param organization - 目标组织方式。
 * @returns 新草稿。
 */
export function updatePhaseOrganization(
  draft: ModeDraft,
  index: number,
  organization: SimpleModeOrganizationKind,
): ModeDraft {
  if (draft.organization.kind !== 'sequence') return draft
  const capabilities = organization === 'tool-loop'
    ? ensureDemand(draft.capabilities, 'tools', 'optional')
    : { ...draft.capabilities }
  return {
    ...draft,
    capabilities,
    organization: {
      kind: 'sequence',
      phases: draft.organization.phases.map((phase, at) =>
        at === index ? { ...phase, organization } : phase),
    },
  }
}

/**
 * 改 planning 策略。
 * @param draft - 草稿。
 * @param planning - 新值。
 * @returns 新草稿。
 */
export function setModePlanning(draft: ModeDraft, planning: boolean): ModeDraft {
  return { ...draft, planning }
}

/**
 * 把草稿序列化成服务端要的模式文件内容；与 {@link serializeModeDraft} 同义，
 * 单独命名让调用点读起来是“交给服务端”。
 * @param draft - 草稿。
 * @returns 文件全文。
 */
export function modeContentOf(draft: ModeDraft): string {
  return serializeModeDraft(draft)
}

/**
 * 判断草稿相对服务端原文是否有未保存改动。
 * @param draft - 草稿。
 * @param baseline - 最近一次读取/保存的内容。
 * @returns 有改动时为 true。
 */
export function isModeDraftDirty(draft: ModeDraft, baseline: string): boolean {
  return serializeModeDraft(draft) !== baseline
}

/**
 * 把能力表转成草稿用的空表以外形状，供测试与预览。
 * @param draft - 草稿。
 * @returns wire 能力表。
 */
export function capabilitiesOf(draft: ModeDraft): ModeCapabilities {
  const capabilities: ModeCapabilities = {}
  for (const id of MODE_CAPABILITY_IDS) {
    const demand = draft.capabilities[id]
    if (demand !== 'absent') capabilities[id] = { required: demand === 'required' }
  }
  return capabilities
}
