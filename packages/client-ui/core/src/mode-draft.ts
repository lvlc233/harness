/**
 * 模式契约的结构化编辑模型：把服务端返回的模式本体读成可编辑草稿，再把草稿
 * 序列化成 `<home>/modes/<id>.md` 的文件全文。
 *
 * 这一层不碰 DOM、不调网络：草稿只表达能力需求、组织方式、策略与正文，保存
 * 时把全文交给 `POST /api/modes`，校验以服务端 `POST /api/modes/validate` 为准。
 *
 * 边界：本地只做输入形状检查（必填与格式）——id 是否填写/是否为 kebab-case、
 * 说明是否只有空白、顺序组织是否至少有一个阶段、阶段 id 是否填写。能力与组织
 * 方式之间的语义（例如工具循环必须声明 tools、单次推理不能把 tools 声明为必需、
 * 阶段 id 是否重复）由服务端裁决，客户端不再镜像这些规则，也不解析模式文件。
 *
 * @module @new-harness/client-ui-core/mode-draft
 */

import { stringify as stringifyYaml } from 'yaml'
import { MODE_CAPABILITY_IDS } from './types.ts'
import type {
  ModeCapabilityId,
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

/** 本地形状检查的结果。 */
export interface ModeAnalysis {
  /** 全部问题，按字段顺序。 */
  readonly issues: readonly ModeIssue[]
  /** 没有问题时为 true，可以发给服务端校验。 */
  readonly ok: boolean
}

/** 模式 id 的形状：小写 kebab-case，与文件名一致。 */
const MODE_ID_PATTERN = /^[a-z][a-z0-9-]*$/

/** front matter 分隔线。 */
const DELIMITER = '---'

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
 *
 * 服务端返回的 `mode` 已经是解析并规范过的契约，客户端不再解析文件全文。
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
 * 本地输入形状检查：只拦必填与格式错误，不复制服务端的跨字段语义。
 *
 * 能力与组织方式的矛盾（工具循环未声明 tools、单次推理把 tools 声明为必需）、
 * 阶段 id 重复、id 与文件名不一致等，都交给 `POST /api/modes/validate` 等服务端
 * 校验；这里的结果只用于提示输入不完整，不能当作“模式合法”的结论。
 * @param draft - 草稿。
 * @returns 问题列表与是否可提交给服务端校验。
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
    draft.organization.phases.forEach((phase, index) => {
      if (phase.id.trim() === '') report(`organization.phases[${index}].id`, '阶段 id 必填')
    })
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
 * 判断草稿相对 baseline 是否有未保存改动。
 *
 * baseline 用 `serializeModeDraft(draftFromContract(detail))` 归一化后的文本，
 * 不用服务端文件原文：客户端不再解析模式文件，原文的注释/排版差异不应显示成
 * “有未保存改动”。
 * @param draft - 草稿。
 * @param baseline - 归一化后的内容。
 * @returns 有改动时为 true。
 */
export function isModeDraftDirty(draft: ModeDraft, baseline: string): boolean {
  return serializeModeDraft(draft) !== baseline
}
