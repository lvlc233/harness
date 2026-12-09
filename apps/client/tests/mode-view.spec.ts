/**
 * 设置 → 模式面板状态机的契约：列表/详情/草稿、内置只读、校验问题、保存后合并列表、
 * 删除、另存副本 id，以及“保存成功但重读失败”不冒充失败。
 *
 * 纯 reducer，不挂 DOM；跨字段语义由 `/api/modes/validate` 的返回 issues 进入面板。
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
import {
  blankModeDraft,
  draftFromContract,
  serializeModeDraft,
} from '@new-harness/client-ui-core/mode-draft'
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
  // 服务端文件排版与客户端序列化不必逐字相同：基线用归一化文本。
  content: '---\nid: plan-execute\norganization:\n  kind: sequence\n  phases:\n    - id: plan\n      organization: single\n    - id: execute\n      organization: tool-loop\n---\n',
}

/**
 * 把面板推进到“已打开一份详情”。
 * @param detail - 服务端详情。
 * @returns 状态。
 */
function loadedState(detail: ModeDetail = DETAIL): ModePanelState {
  const listed = modePanelReducer(INITIAL_MODE_PANEL_STATE, {
    type: 'listed',
    list: [{
      id: detail.id,
      ...(detail.description === undefined ? {} : { description: detail.description }),
      builtin: detail.builtin,
      routable: true,
    }],
  })
  return modePanelReducer(listed, {
    type: 'loaded',
    detail,
    draft: draftFromContract(detail),
  })
}

test('1) listed → loaded：内置只读、基线是归一化文本、初始无改动', () => {
  const state = loadedState()
  assert.equal(state.selectedId, 'plan-execute')
  assert.equal(state.builtin, true)
  assert.equal(state.baseline, serializeModeDraft(draftFromContract(DETAIL)))
  assert.equal(state.creating, false)
  assert.equal(modeDraftDirty(state), false, '服务端原文排版不同不应造成假 dirty')
  assert.equal(canSaveModeDraft(state), false, '内置模式不能保存')
  assert.equal(state.issues.length, 0)
})

test('2) edited 更新草稿并重算形状问题；内置仍然不能保存', () => {
  const state = loadedState()
  const edited = modePanelReducer(state, {
    type: 'edited',
    draft: { ...state.draft!, description: '改过的说明' },
  })
  assert.equal(modeDraftDirty(edited), true)
  assert.equal(edited.issues.length, 0, '改说明只是内容变化，不是形状错误')
  assert.equal(canSaveModeDraft(edited), false, '内置模式仍然不能保存')

  const emptyPhase = modePanelReducer(edited, {
    type: 'edited',
    draft: {
      ...state.draft!,
      organization: { kind: 'sequence', phases: [{ id: '', organization: 'single' }] },
    },
  })
  assert.ok(emptyPhase.issues.some((issue) => issue.field === 'organization.phases[0].id'))
  assert.equal(canSaveModeDraft(emptyPhase), false)
})

test('3) 自定义模式：保存可用；服务端跨字段问题进入面板并阻止保存', () => {
  const detail: ModeDetail = { ...DETAIL, id: 'review', builtin: false }
  const draft = draftFromContract(detail)
  const loaded = modePanelReducer(INITIAL_MODE_PANEL_STATE, {
    type: 'loaded',
    detail: { ...detail, content: serializeModeDraft(draft) },
    draft,
  })
  assert.equal(canSaveModeDraft(loaded), true)

  // 工具循环没声明 tools：客户端形状检查放行，由服务端返回问题。
  const failed = modePanelReducer(loaded, {
    type: 'validated',
    validation: {
      ok: false,
      issues: [{ field: '', message: 'organization requires the "tools" capability' }],
    },
  })
  assert.equal(failed.busy, false)
  assert.equal(failed.issues.length, 1)
  assert.match(failed.issues[0]?.message ?? '', /tools/)
  assert.equal(canSaveModeDraft(failed), false)

  const passed = modePanelReducer(failed, { type: 'validated', validation: { ok: true, issues: [] } })
  assert.equal(passed.issues.length, 0)
  assert.equal(canSaveModeDraft(passed), true)
})

test('4) saved：新 id 插进列表，基线归一化，不再是 creating', () => {
  const detail: ModeDetail = { ...DETAIL, id: 'custom-review', builtin: false }
  const draft = { ...draftFromContract(detail), description: 'review diff' }
  const created = modePanelReducer(INITIAL_MODE_PANEL_STATE, { type: 'new', draft })
  assert.equal(created.creating, true)
  assert.equal(created.selectedId, undefined)
  assert.equal(modeDraftDirty(created), false, '新草稿刚创建时不算已有未保存改动')

  const saved = modePanelReducer(created, {
    type: 'saved',
    detail: { ...detail, description: 'review diff' },
    draft,
  })
  assert.equal(saved.selectedId, 'custom-review')
  assert.equal(saved.creating, false)
  assert.equal(saved.builtin, false)
  assert.equal(saved.baseline, serializeModeDraft(draft))
  assert.equal(modeDraftDirty(saved), false)
  assert.ok(saved.list.some((entry) => entry.id === 'custom-review'))
})

test('5) saved-unread：文件已落盘时不冒充失败，列表与基线照常更新', () => {
  const detail: ModeDetail = { ...DETAIL, id: 'review', builtin: false }
  const draft = { ...draftFromContract(detail), description: '重读失败前的草稿' }
  const created = modePanelReducer(INITIAL_MODE_PANEL_STATE, { type: 'new', draft })
  const saved = modePanelReducer(created, {
    type: 'saved-unread',
    id: 'review',
    description: '重读失败前的草稿',
    draft,
  })
  assert.equal(saved.selectedId, 'review')
  assert.equal(saved.builtin, false)
  assert.equal(saved.creating, false)
  assert.equal(saved.error, undefined)
  assert.equal(saved.busy, false)
  assert.equal(modeDraftDirty(saved), false)
  assert.ok(saved.list.some((entry) => entry.id === 'review' && entry.builtin === false))
})

test('6) deleted 清空选择并保留其它列表项；副本 id 不与现有列表冲突', () => {
  const state = modePanelReducer(loadedState(), { type: 'deleted', id: 'plan-execute' })
  assert.equal(state.selectedId, undefined)
  assert.equal(state.draft, undefined)
  assert.deepEqual(state.list, [])

  const list = [
    { id: 'chat', builtin: true, routable: true },
    { id: 'react-copy', builtin: false, routable: false },
    { id: 'react-copy-2', builtin: false, routable: false },
  ]
  assert.equal(suggestCopyId('react', list), 'react-copy-3')
  assert.equal(suggestCopyId('', list), 'custom-mode')
})

test('7) copy 与 new 都进入可编辑的 creating 状态', () => {
  const draft = blankModeDraft('chat-copy')
  const copied = modePanelReducer(loadedState(), { type: 'copy', draft })
  assert.equal(copied.creating, true)
  assert.equal(copied.selectedId, undefined)
  assert.equal(copied.builtin, false)
  assert.equal(copied.draft?.id, 'chat-copy')
  assert.equal(modeDraftDirty(copied), false)
})
