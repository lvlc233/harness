/**
 * 会话预算页的纯逻辑契约：摘要、表单校验与 reducer（错误回滚、成功替换、空态）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  INITIAL_BUDGET_STATE,
  budgetReducer,
  draftFromView,
  parseBudgetDraft,
  summarizeBudget,
} from '@new-harness/client-ui-settings'
import type { BudgetState } from '@new-harness/client-ui-settings'

/** 一份带预算与用量的视图。 */
const VIEW = {
  budget: { maxTotalTokens: 1000, maxInputTokens: 600, maxOutputTokens: 400 },
  usage: { inputTokens: 300, outputTokens: 200, totalTokens: 500 },
} as const

test('1) 未设置预算：空态、用量可见、不判超限', () => {
  const summary = summarizeBudget({ usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
  assert.equal(summary.hasBudget, false)
  assert.equal(summary.maxTotal, undefined)
  assert.equal(summary.remaining, undefined)
  assert.equal(summary.usedTotal, 15)
  assert.equal(summary.overLimit, false)
  assert.deepEqual(summary.overReasons, [])
  assert.deepEqual(summarizeBudget(null), {
    hasBudget: false,
    usedInput: 0,
    usedOutput: 0,
    usedTotal: 0,
    overLimit: false,
    overReasons: [],
  })
})

test('2) 有预算：remaining/分量上限与格式数据', () => {
  const summary = summarizeBudget(VIEW)
  assert.equal(summary.hasBudget, true)
  assert.equal(summary.maxTotal, 1000)
  assert.equal(summary.maxInput, 600)
  assert.equal(summary.maxOutput, 400)
  assert.equal(summary.usedTotal, 500)
  assert.equal(summary.remaining, 500)
  assert.equal(summary.overLimit, false)
})

test('3) 超限：总/输入/输出分别给出原因，remaining 可为负', () => {
  const over = summarizeBudget({
    budget: { maxTotalTokens: 1000, maxInputTokens: 100, maxOutputTokens: 50 },
    usage: { inputTokens: 150, outputTokens: 60, totalTokens: 1200 },
  })
  assert.equal(over.overLimit, true)
  assert.equal(over.remaining, -200)
  assert.deepEqual(over.overReasons, ['total 1200/1000', 'input 150/100', 'output 60/50'])

  const totalOnly = summarizeBudget({
    budget: { maxTotalTokens: 10 },
    usage: { inputTokens: 6, outputTokens: 6, totalTokens: 12 },
  })
  assert.deepEqual(totalOnly.overReasons, ['total 12/10'])
})

test('4) 表单回填与校验：total 必填、正整数、分项可选', () => {
  assert.deepEqual(draftFromView(VIEW), { total: '1000', input: '600', output: '400' })
  assert.deepEqual(draftFromView(null), { total: '', input: '', output: '' })

  assert.deepEqual(parseBudgetDraft({ total: '1000', input: '', output: '' }), {
    budget: { maxTotalTokens: 1000 },
  })
  assert.deepEqual(parseBudgetDraft({ total: '1000', input: '600', output: '400' }), {
    budget: { maxTotalTokens: 1000, maxInputTokens: 600, maxOutputTokens: 400 },
  })
  assert.deepEqual(parseBudgetDraft({ total: ' 42 ', input: ' ', output: '' }), {
    budget: { maxTotalTokens: 42 },
  })

  assert.equal(parseBudgetDraft({ total: '', input: '', output: '' }).field, 'total')
  assert.match(parseBudgetDraft({ total: '', input: '', output: '' }).error ?? '', /必填/)
  assert.equal(parseBudgetDraft({ total: '0', input: '', output: '' }).field, 'total')
  assert.equal(parseBudgetDraft({ total: '1.5', input: '', output: '' }).field, 'total')
  assert.equal(parseBudgetDraft({ total: '10', input: '0', output: '' }).field, 'input')
  assert.equal(parseBudgetDraft({ total: '10', input: '', output: '-1' }).field, 'output')
})

test('5) reducer：加载→成功替换；保存失败保留旧视图（错误回滚）', () => {
  assert.deepEqual(INITIAL_BUDGET_STATE, { view: null, loading: true, busy: false })

  let state: BudgetState = budgetReducer(INITIAL_BUDGET_STATE, { type: 'loaded', view: VIEW })
  assert.equal(state.loading, false)
  assert.deepEqual(state.view, VIEW)

  state = budgetReducer(state, { type: 'saving' })
  assert.equal(state.busy, true)
  assert.equal(state.error, undefined)

  // 失败：保留旧视图，只写错误、结束 busy。
  const failed = budgetReducer(state, { type: 'failed', error: 'budget.maxTotalTokens is required' })
  assert.deepEqual(failed.view, VIEW)
  assert.equal(failed.busy, false)
  assert.equal(failed.loading, false)
  assert.equal(failed.error, 'budget.maxTotalTokens is required')

  // 成功：替换视图并清错误。
  const saved = budgetReducer(failed, { type: 'saved', view: { budget: { maxTotalTokens: 2000 } } })
  assert.deepEqual(saved.view, { budget: { maxTotalTokens: 2000 } })
  assert.equal(saved.error, undefined)
  assert.equal(saved.busy, false)

  // loading 保留旧视图（切换会话时不会瞬间闪成空态）。
  const reloading = budgetReducer(saved, { type: 'loading' })
  assert.deepEqual(reloading.view, saved.view)
  assert.equal(reloading.loading, true)
})
