/**
 * 修剪契约：头+标记+尾、预算与阈值、代理对不被切断。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PRUNE_MARKER, PRUNE_MARKER_TOKENS, planPrune } from '../src/index.ts'
import { estimateTextTokens } from '@new-harness/llm-token-meter'

test('C9 头+标记+尾 ≤ pruneTokens，且严格小于原文', () => {
  const source = 'a'.repeat(4_000)
  const plan = planPrune(source, 100, 0.75)
  assert.ok(plan !== undefined)
  assert.ok(plan.content.includes(PRUNE_MARKER))
  assert.ok(plan.beforeTokens > 100)
  assert.ok(plan.afterTokens <= 100)
  assert.ok(plan.afterTokens < plan.beforeTokens)
  assert.equal(estimateTextTokens(plan.content), plan.afterTokens)
  assert.ok(plan.content.startsWith('a'))
  assert.ok(plan.content.endsWith('a'))
})

test('C9 未超过阈值、或修剪关闭时不替换', () => {
  assert.equal(planPrune('short text', 100, 0.75), undefined)
  assert.equal(planPrune('a'.repeat(4_000), 0, 0.75), undefined)
  assert.equal(planPrune('a'.repeat(4_000), PRUNE_MARKER_TOKENS, 0.75), undefined)
})

test('C9 略超阈值时也不得变长', () => {
  const source = 'a'.repeat(404) // 101 token
  const plan = planPrune(source, 100, 0.75)
  assert.ok(plan !== undefined)
  assert.ok(plan.afterTokens <= 100)
  assert.ok(plan.afterTokens < 101)
  assert.ok(plan.content.length < source.length)
})

test('C9 按码点切片，不切断代理对', () => {
  const source = '😀'.repeat(2_000)
  const plan = planPrune(source, 100, 0.75)
  assert.ok(plan !== undefined)
  // 孤立的代理项在结果里不能出现。
  assert.doesNotMatch(plan.content, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
  assert.doesNotMatch(plan.content, /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  assert.ok(plan.afterTokens <= 100)
})

test('预算里先扣标记价：头尾比例按剩余预算分配', () => {
  const source = 'a'.repeat(4_000)
  const plan = planPrune(source, 200, 0.5)
  assert.ok(plan !== undefined)
  const markerAt = plan.content.indexOf(PRUNE_MARKER)
  const head = plan.content.slice(0, markerAt)
  const tail = plan.content.slice(markerAt + PRUNE_MARKER.length)
  const headPrice = estimateTextTokens(head)
  const tailPrice = estimateTextTokens(tail)
  assert.ok(headPrice <= Math.floor((200 - PRUNE_MARKER_TOKENS) * 0.5))
  assert.ok(tailPrice <= 200 - PRUNE_MARKER_TOKENS - Math.floor((200 - PRUNE_MARKER_TOKENS) * 0.5))
})
