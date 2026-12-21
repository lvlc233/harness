import assert from 'node:assert/strict'
import { test } from 'node:test'

const { buildContextAudit } = await import(new URL('../host/audit.mjs', import.meta.url).href)

const estimate = { text: 12, files: 2, tools: 0, images: 3, unknownImages: 0, total: 17 }
const route = { step: 1, provider: 'p', model: 'm' }
const header = { type: 'request/header', seq: 1, time: 1, data: { ...route, estimate } }
const snapshot = {
  type: 'request/snapshot', seq: 2, time: 2,
  data: {
    step: 1, hash: 'a',
    snapshot: { system: 'abcd', injected: ['wxyz'], context: { sections: [] }, tools: [] },
  },
}

function attempt(attempt: number, fields: object) {
  return {
    type: 'assistant/attempt', seq: 2 + attempt, time: 2 + attempt,
    data: { ...route, attempt, outcome: 'completed', ...fields },
  }
}

test('请求头的文本始终计入输入，快照只拆出系统文本，动态注入仍属于消息', () => {
  const { steps } = buildContextAudit([
    header, snapshot,
    { ...header, seq: 3, data: { ...header.data, step: 2 } },
    { type: 'request/snapshot', seq: 4, time: 4, data: { step: 2, hash: 'a' } },
    { ...header, seq: 5, data: { ...header.data, step: 3 } },
  ], 's')
  for (const step of steps) {
    const parts = new Map<string, number>(step.composition.map(({ key, tokens }: { key: string; tokens: number }) => [key, tokens]))
    assert.equal([...parts.values()].reduce((sum, value) => sum + value, 0), step.total)
    assert.equal(parts.get('conversation'), step.step === 3 ? 12 : 11)
    assert.equal(parts.get('system'), step.step === 3 ? undefined : 1)
  }
  assert.equal(steps[2].fixedShare, null)
})

test('缺失或自相矛盾的估算明确报告请求位置', () => {
  for (const data of [route, { ...route, estimate: { ...estimate, total: 16 } }]) {
    assert.throws(() => buildContextAudit([{ ...header, data }], 's'), /request\/header.*seq 1.*estimate/)
  }
})

test('没有回执或某一次没有计时，不能显示成耗时零或部分总时长', () => {
  const audit = (...attempts: object[]) => buildContextAudit([header, snapshot, ...attempts], 's')
  assert.equal(audit().steps[0].durationMs, null)
  assert.equal(audit(attempt(1, { durationMs: 0 })).steps[0].durationMs, 0)
  const unknown = audit(attempt(1, { outcome: 'failed' }), attempt(2, { durationMs: 8 }))
  assert.equal(unknown.steps[0].durationMs, null)
  assert.equal(unknown.summary.unknownUsageAttempts, 2)
  assert.equal(unknown.summary.inputTokens, null)
  assert.equal(unknown.summary.outputTokens, null)
})

test('只取 record 的缓存计量，失败和成功回执都计入，缓存已包含在输入中', () => {
  const audit = buildContextAudit([
    header, snapshot,
    attempt(1, { outcome: 'failed', durationMs: 5, usage: { inputTokens: 10, outputTokens: 0, cacheWriteTokens: 4 } }),
    attempt(2, { durationMs: 8, usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 6 } }),
    attempt(3, { durationMs: 2, usage: { inputTokens: 8, outputTokens: 2, prompt_cache_hit_tokens: 6 } }),
  ], 's')
  assert.equal(audit.steps[0].durationMs, 15)
  assert.equal(audit.summary.inputTokens, 30)
  assert.equal(audit.summary.outputTokens, 5)
  assert.equal(audit.realReceipts.calls, 2)
  assert.equal(audit.realReceipts.totalCalls, 3)
  assert.equal(audit.realReceipts.inputTokens, 22)
  assert.equal(audit.realReceipts.readTokens, 6)
  assert.equal(audit.realReceipts.writeTokens, 4)
})
