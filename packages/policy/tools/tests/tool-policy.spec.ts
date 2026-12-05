/**
 * 工具策略的契约测试：allow/deny/fallback 与只读预设。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ToolCall } from '@new-harness/llm'
import { createToolPolicy, readOnlyToolsPolicy } from '../src/index.ts'

/** 造一个只有名字的调用。 */
function call(name: string): ToolCall {
  return { callId: 'c1', name, arguments: '{}' }
}

test('1) deny 优先，allow 放行，fallback 生效', () => {
  const guard = createToolPolicy({
    allow: ['read_file', 'write_file'],
    deny: ['write_file'],
    fallback: 'allow',
  })
  assert.equal(guard(call('read_file'), { signal: new AbortController().signal }), undefined)
  assert.match(guard(call('write_file'), { signal: new AbortController().signal })?.content ?? '', /blocked/)
  assert.equal(guard(call('other'), { signal: new AbortController().signal }), undefined)
})

test('2) 默认 fallback 是 deny', () => {
  const guard = createToolPolicy({ allow: ['read_file'] })
  assert.match(guard(call('run_command'), { signal: new AbortController().signal })?.content ?? '', /blocked/)
})

test('3) 只读预设允许读取，拒绝写入/执行与未知工具', () => {
  const guard = readOnlyToolsPolicy()
  const context = { signal: new AbortController().signal }
  assert.equal(guard(call('read_file'), context), undefined)
  assert.equal(guard(call('find_files'), context), undefined)
  assert.match(guard(call('write_file'), context)?.content ?? '', /blocked/)
  assert.match(guard(call('run_command'), context)?.content ?? '', /blocked/)
  assert.match(guard(call('mcp__danger'), context)?.content ?? '', /blocked/)
})
