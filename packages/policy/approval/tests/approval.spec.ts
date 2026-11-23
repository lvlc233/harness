/**
 * 审批策略的契约测试：deny 优先、allow 命中、fallback 与无规则。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApprovalPolicy } from '../src/index.ts'

test('1) deny 优先于 allow', () => {
  const policy = createApprovalPolicy({
    allow: [/^npm test/],
    deny: [/rm -rf/],
    fallback: 'ask',
  })
  assert.equal(policy.decide('rm -rf /'), 'deny')
  assert.equal(policy.decide('npm test'), 'allow')
  assert.equal(policy.decide('git status'), 'ask')
})

test('2) 没有规则时使用 fallback', () => {
  assert.equal(createApprovalPolicy().decide('anything'), 'ask')
  assert.equal(createApprovalPolicy({ fallback: 'allow' }).decide('anything'), 'allow')
  assert.equal(createApprovalPolicy({ fallback: 'deny' }).decide('anything'), 'deny')
})

test('3) 正则按整条命令匹配，可命中参数', () => {
  const policy = createApprovalPolicy({ allow: [/^git (status|diff)\b/] })
  assert.equal(policy.decide('git status --short'), 'allow')
  assert.equal(policy.decide('git push'), 'ask')
})
