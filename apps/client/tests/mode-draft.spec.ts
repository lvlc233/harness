/**
 * 模式契约草稿的纯逻辑契约：文件解析/序列化往返、能力需求、组织方式与本地结构检查。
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
  parseModeDraft,
  removePhase,
  serializeModeDraft,
  setCapabilityDemand,
  setModeId,
  setOrganizationKind,
  updatePhaseId,
  updatePhaseOrganization,
} from '@new-harness/client-ui-core/mode-draft'

/** 一份 plan-execute 形状的模式文件。 */
const PLAN_EXECUTE = `---
id: plan-execute
description: "Sequence: one planning inference without tools, then a tool loop."
capabilities:
  model:
    required: true
  tools:
    required: false
organization:
  kind: sequence
  phases:
    - id: plan
      organization: single
    - id: execute
      organization: tool-loop
policies:
  planning: true
---

Plan before executing. The first phase is a single reasoning step without tools.
`

test('1) 解析 → 序列化往返：能力、阶段、策略、正文都保留，且不出现节点/骨架字段', () => {
  const draft = parseModeDraft(PLAN_EXECUTE)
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
  const again = parseModeDraft(text)
  assert.deepEqual(again, draft)
  assert.equal(serializeModeDraft(again), text)
})

test('2) 未知字段与旧拓扑形状失败关闭', () => {
  const header = (body: string): string => `---\nid: legacy\ncapabilities:\n  model:\n    required: true\norganization: single\n${body}---\n`
  assert.throws(() => parseModeDraft(header('skeleton: []\n')), /skeleton/)
  assert.throws(() => parseModeDraft(header('nodes:\n  - id: a\n')), /nodes/)
  assert.throws(() => parseModeDraft(header('prompt: body\n')), /prompt 属于正文/)
  assert.throws(
    () => parseModeDraft('---\nid: bad\ncapabilities:\n  model: deepseek-chat\norganization: single\n---\n'),
    /capabilities\.model/,
  )
  assert.throws(
    () => parseModeDraft('---\nid: BadId\ncapabilities:\n  model:\n    required: true\norganization: single\n---\n'),
    /kebab-case/,
  )
  assert.throws(
    () => parseModeDraft('---\nid: seq\ncapabilities:\n  model:\n    required: true\norganization:\n  kind: sequence\n  phases: []\n---\n'),
    /至少要有一个阶段/,
  )
})

test('3) 本地结构检查：组织所需能力、单次推理不能必需工具、阶段 id 唯一', () => {
  const toolLoop = blankModeDraft('custom')
  const missingTools = analyzeModeDraft(setOrganizationKind(toolLoop, 'tool-loop'))
  assert.equal(missingTools.ok, true, '切到工具循环时自动声明 tools 可选')

  const broken = setCapabilityDemand(setOrganizationKind(toolLoop, 'tool-loop'), 'tools', 'absent')
  assert.equal(analyzeModeDraft(broken).ok, false)
  assert.match(analyzeModeDraft(broken).issues[0]?.message ?? '', /tools/)

  const singleRequiresTools = setCapabilityDemand(blankModeDraft('single'), 'tools', 'required')
  const issues = analyzeModeDraft(singleRequiresTools).issues
  assert.ok(issues.some((issue) => issue.field === 'capabilities.tools'))

  const missingModel = setCapabilityDemand(blankModeDraft('nomodel'), 'model', 'absent')
  assert.ok(analyzeModeDraft(missingModel).issues.some((issue) => issue.field === 'capabilities.model'))

  let sequence = setOrganizationKind(blankModeDraft('seq'), 'sequence')
  sequence = updatePhaseId(sequence, 1, 'plan')
  assert.ok(analyzeModeDraft(sequence).issues.some((issue) => issue.message.includes('重复')))
  assert.equal(analyzeModeDraft(setModeId(sequence, 'Bad Id')).issues[0]?.field, 'id')
})

test('4) 阶段增删与组织方式切换', () => {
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

test('5) draftFromContract 把 required/optional/absent 与 planning 映射回草稿', () => {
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
