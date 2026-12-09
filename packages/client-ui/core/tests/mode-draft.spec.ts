/**
 * 模式契约草稿的纯逻辑契约：服务端模式本体 → 草稿 → 归一化文本、能力需求、
 * 组织方式，以及“本地只做形状检查、跨字段语义交给服务端”的分工。
 *
 * 模式是能力组织契约；草稿里没有节点、边、骨架或具体模型/工具名。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  addPhase,
  analyzeModeDraft,
  blankModeDraft,
  draftFromContract,
  isModeDraftDirty,
  modeContentOf,
  removePhase,
  serializeModeDraft,
  setCapabilityDemand,
  setModeDescription,
  setModeId,
  setOrganizationKind,
  updatePhaseId,
  updatePhaseOrganization,
} from '@new-harness/client-ui-core/mode-draft'
import type { ModeContract } from '@new-harness/client-ui-core/types'

/** 一份 plan-execute 形状的服务端模式本体。 */
const PLAN_EXECUTE: ModeContract = {
  id: 'plan-execute',
  description: 'Sequence: one planning inference without tools, then a tool loop.',
  prompt: 'Plan before executing. The first phase is a single reasoning step without tools.',
  capabilities: { model: { required: true }, tools: { required: false } },
  organization: {
    kind: 'sequence',
    phases: [
      { id: 'plan', organization: { kind: 'single' } },
      { id: 'execute', organization: { kind: 'tool-loop' } },
    ],
  },
  policies: { planning: true },
}

test('1) 服务端模式本体 → 草稿 → 归一化文本：能力、阶段、策略、正文都保留，且没有旧拓扑字段', () => {
  const draft = draftFromContract(PLAN_EXECUTE)
  assert.equal(draft.id, 'plan-execute')
  assert.equal(draft.capabilities.model, 'required')
  assert.equal(draft.capabilities.tools, 'optional')
  assert.equal(draft.capabilities.mcp, 'absent')
  assert.equal(draft.organization.kind, 'sequence')
  assert.deepEqual(
    draft.organization.phases.map((phase) => `${phase.id}:${phase.organization}`),
    ['plan:single', 'execute:tool-loop'],
  )
  assert.equal(draft.planning, true)
  assert.match(draft.prompt, /^Plan before executing\./)

  const text = serializeModeDraft(draft)
  assert.match(text, /^---\n/)
  assert.match(text, /organization:\n {2}kind: sequence/)
  assert.doesNotMatch(text, /skeleton|nodes|edges|prompt:/)
  // 同一个草稿每次序列化都一样，服务端保存后重新读取的基线才能用归一化文本比较。
  assert.equal(modeContentOf(draft), text)
  assert.equal(serializeModeDraft(draftFromContract(PLAN_EXECUTE)), text)
  assert.equal(isModeDraftDirty(draft, text), false)
})

test('2) 本地形状检查：只拦 id/description/phases 形状，跨字段语义留给服务端', () => {
  // id 形状。
  assert.equal(analyzeModeDraft(setModeId(blankModeDraft('custom'), 'Bad Id')).issues[0]?.field, 'id')
  assert.equal(analyzeModeDraft(blankModeDraft('')).issues[0]?.message, 'id 必填')
  // description 不能只有空白。
  const blankDescription = setModeDescription(blankModeDraft('custom'), '   ')
  assert.ok(analyzeModeDraft(blankDescription).issues.some((issue) => issue.field === 'description'))
  // sequence 至少要有一个阶段、阶段 id 必填。
  const noPhases = {
    ...setOrganizationKind(blankModeDraft('seq'), 'sequence'),
    organization: { kind: 'sequence' as const, phases: [] },
  }
  assert.ok(analyzeModeDraft(noPhases).issues.some((issue) => issue.field === 'organization.phases'))
  const emptyPhase = updatePhaseId(setOrganizationKind(blankModeDraft('seq'), 'sequence'), 0, '')
  assert.ok(
    analyzeModeDraft(emptyPhase).issues.some((issue) => issue.field === 'organization.phases[0].id'),
  )

  // 跨字段语义不在客户端判：
  // 工具循环没声明 tools、单次推理把 tools 声明为必需、阶段 id 重复，都交给 /api/modes/validate。
  const missingTools = setCapabilityDemand(setOrganizationKind(blankModeDraft('loop'), 'tool-loop'), 'tools', 'absent')
  assert.equal(analyzeModeDraft(missingTools).ok, true)
  const singleRequiresTools = setCapabilityDemand(blankModeDraft('single'), 'tools', 'required')
  assert.equal(analyzeModeDraft(singleRequiresTools).ok, true)
  const missingModel = setCapabilityDemand(blankModeDraft('nomodel'), 'model', 'absent')
  assert.equal(analyzeModeDraft(missingModel).ok, true)
  const duplicatePhases = updatePhaseId(setOrganizationKind(blankModeDraft('dup'), 'sequence'), 1, 'plan')
  assert.equal(analyzeModeDraft(duplicatePhases).ok, true)
})

test('3) 阶段增删与组织方式切换', () => {
  let draft = setOrganizationKind(blankModeDraft('seq'), 'sequence')
  assert.deepEqual(draft.organization.phases.map((phase) => phase.id), ['plan', 'execute'])
  draft = addPhase(draft)
  assert.equal(draft.organization.phases.length, 3)
  draft = updatePhaseOrganization(draft, 2, 'tool-loop')
  assert.equal(draft.organization.phases[2]?.organization, 'tool-loop')
  draft = removePhase(draft, 1)
  assert.deepEqual(draft.organization.phases.map((phase) => phase.id), ['plan', 'phase-3'])
  // 切回单次推理：阶段清空，序列化时不写 phases。
  const single = setOrganizationKind(draft, 'single')
  assert.equal(single.organization.phases.length, 0)
  assert.doesNotMatch(serializeModeDraft(single), /phases/)
})

test('4) draftFromContract 把 required/optional/absent 与 planning 映射回草稿', () => {
  const draft = draftFromContract({
    id: 'chat',
    description: 'chat',
    prompt: 'answer directly',
    capabilities: { model: { required: true }, tools: { required: false } },
    organization: { kind: 'single' },
    policies: { planning: false },
  })
  assert.equal(draft.capabilities.model, 'required')
  assert.equal(draft.capabilities.tools, 'optional')
  assert.equal(draft.capabilities.memory, 'absent')
  assert.equal(draft.planning, false)
  const text = serializeModeDraft(draft)
  assert.match(text, /capabilities:\n {2}model:\n {4}required: true\n {2}tools:\n {4}required: false/)
  assert.doesNotMatch(text, /policies/)
})
