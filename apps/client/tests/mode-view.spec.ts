/**
 * 设置 → 模式面板状态机的契约：列表/详情/草稿、内置只读、校验问题、保存后合并列表、
 * 删除与另存副本 id。纯 reducer，不挂 DOM。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  INITIAL_MODE_PANEL_STATE,
  canSaveModeDraft,
  modeDraftDirty,
  modePanelReducer,
  suggestCopyId,
} from '@new-harness/client-ui-settings/mode-view'
import { blankModeDraft, draftFromContract, serializeModeDraft } from '@new-harness/client-ui-core/mode-draft'
import type { ModePanelState } from '@new-harness/client-ui-settings/mode-view'
import type { ModeDetail } from '@new-harness/client-ui-core/types'

/** plan-execute 形状的服务端详情。 */
const DETAIL: ModeDetail = {
  id: 'plan-execute',
  description: '先计划再执行',
  prompt: 'Plan first.',
  capabilities: { model: { required: true }, tools: { required: false } },
  organization: {
    kind: 'sequence',
    phases: [
      { id: 'plan', organization: { kind: 'single' } },
      { id: 'execute', organization: { kind: 'tool-loop' } },
    ],
  },
  policies: { planning: true },
  builtin: true,
  content: serializeModeDraft(draftFromContract({
    id: 'plan-execute',
    description: '先计划再执行',
    prompt: 'Plan first.',
    capabilities: { model: { required: true }, tools: { required: false } },
    organization: {
      kind: 'sequence',
      phases: [
        { id: 'plan', organization: { kind: 'single' } },
        { id: 'execute', organization: { kind: 'tool-loop' } },
      ],
    },
    policies: { planning: true },
  })),
}

/**
 * 把面板推进到“已打开一份内置详情”。
 * @returns 状态。
 */
function loadedState(): ModePanelState {
  const listed = modePanelReducer(INITIAL_MODE_PANEL_STATE, {
    type: 'listed',
    list: [{ id: 'plan-execute', description: '先计划再执行', builtin: true }],
  })
  return modePanelReducer(listed, {
    type: 'loaded',
    detail: DETAIL,
    draft: draftFromContract(DETAIL),
  })
}

test('1) listed → loaded：内置只读、基线来自服务端原文、初始无改动', () => {
  const state = loadedState()
  assert.equal(state.selectedId, 'plan-execute')
  assert.equal(state.builtin, true)
  assert.equal(state.baseline, DETAIL.content)
  assert.equal(state.creating, false)
  assert.equal(modeDraftDirty(state), false)
  assert.equal(canSaveModeDraft(state), false, '内置模式不能保存')
  assert.equal(state.issues.length, 0)
})

test('2) edited 更新草稿并重算本地问题；内置仍然不能保存', () => {
  const state = loadedState()
  const edited = modePanelReducer(state, {
    type: 'edited',
    draft: { ...state.draft!, capabilities: { ...state.draft!.capabilities, model: 'absent' } },
  })
  assert.equal(modeDraftDirty(edited), true)
  assert.ok(edited.issues.some((issue) => issue.field === 'capabilities.model'))
  assert.equal(canSaveModeDraft(edited), false)
})

test('3) 自定义模式：保存可用；服务端校验失败时问题进入面板', () => {
  const detail: ModeDetail = { ...DETAIL, id: 'review', builtin: false }
  const draft = draftFromContract(detail)
  // 基线用“已经保存过的内容”，这样草稿本身没有未保存改动。
  const loaded = modePanelReducer(INITIAL_MODE_PANEL_STATE, {
    type: 'loaded',
    detail: { ...detail, content: serializeModeDraft(draft) },
    draft,
  })
  assert.equal(canSaveModeDraft(loaded), true)

  const failed = modePanelReducer(loaded, {
    type: 'validated',
    validation: { ok: false, issues: [{ field: 'organization.phases[0].id', message: '阶段 id 重复' }] },
  })
  assert.equal(failed.busy, false)
  assert.equal(failed.issues.length, 1)
  assert.equal(canSaveModeDraft(failed), false)

  const passed = modePanelReducer(failed, { type: 'validated', validation: { ok: true, issues: [] } })
  assert.equal(passed.issues.length, 0)
})

test('4) saved：新 id 插进列表，基线更新，不再是 creating', () => {
  const detail: ModeDetail = { ...DETAIL, id: 'custom-review', builtin: false }
  const draft = { ...draftFromContract(detail), description: 'review diff' }
  const created = modePanelReducer(INITIAL_MODE_PANEL_STATE, { type: 'new', draft })
  assert.equal(created.creating, true)
  assert.equal(created.selectedId, undefined)

  const content = serializeModeDraft(draft)
  const saved = modePanelReducer(created, {
    type: 'saved',
    detail: { ...detail, content, description: 'review diff' },
    draft,
  })
  assert.equal(saved.selectedId, 'custom-review')
  assert.equal(saved.creating, false)
  assert.equal(saved.builtin, false)
  assert.equal(saved.baseline, content)
  assert.equal(modeDraftDirty(saved), false)
  assert.ok(saved.list.some((entry) => entry.id === 'custom-review'))
})

test('5) deleted 清空选择并保留其它列表项；副本 id 不与现有列表冲突', () => {
  const state = modePanelReducer(loadedState(), { type: 'deleted', id: 'plan-execute' })
  assert.equal(state.selectedId, undefined)
  assert.equal(state.draft, undefined)
  assert.deepEqual(state.list, [])

  const list = [
    { id: 'chat', builtin: true },
    { id: 'react-copy', builtin: false },
    { id: 'react-copy-2', builtin: false },
  ]
  assert.equal(suggestCopyId('react', list), 'react-copy-3')
  assert.equal(suggestCopyId('', list), 'custom-mode')
})

test('6) copy 与 new 都进入可编辑的 creating 状态', () => {
  const draft = blankModeDraft('chat-copy')
  const copied = modePanelReducer(loadedState(), { type: 'copy', draft })
  assert.equal(copied.creating, true)
  assert.equal(copied.selectedId, undefined)
  assert.equal(copied.builtin, false)
  assert.equal(copied.draft?.id, 'chat-copy')
})
