/**
 * 生成参数的 CLI 契约：三个 flag 的解析与校验，以及「显式 flag > profile
 * route 行」的合并顺序。再往下的 llm.json provider 默认与模型元数据默认由
 * `prepareCall()` 在调用时补齐，不在入口展开。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BASE_ROWS, resolveRows } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'
import { parseChat } from '../src/args/chat.ts'
import { parseRun } from '../src/args/run.ts'
import { harnessOptionsFromProfile } from '../src/harness-options.ts'

/**
 * 造一个只改了 route 行的 profile。
 * @param config - route 行的 config。
 * @returns 可直接交给 harnessOptionsFromProfile 的解析结果。
 */
function profileWithRoute(config: Readonly<Record<string, unknown>>): ResolvedProfile {
  return {
    name: 'default',
    entry: 'chat',
    bundles: [],
    compose: [],
    rows: resolveRows(BASE_ROWS, [{ id: 'route', config }]).rows,
    warnings: [],
  }
}

test('1) --reasoning-effort / --max-tokens / --temperature 解析进 harness 选项', () => {
  const args = parseChat(['--reasoning-effort', 'high', '--max-tokens', '2048', '--temperature', '0.3'])
  const options = harnessOptionsFromProfile(args, '.harness', {}, profileWithRoute({
    provider: 'openai',
    model: 'gpt-x',
  }))
  assert.deepEqual(options.generation, { reasoningEffort: 'high', maxTokens: 2048, temperature: 0.3 })
})

test('2) 优先级：显式 flag > profile route 行，逐字段回落', () => {
  const profile = profileWithRoute({
    provider: 'openai',
    model: 'gpt-x',
    reasoningEffort: 'low',
    maxTokens: 1024,
    temperature: 0.2,
    stop: ['END'],
  })

  // 没有 flag：route 行的字段原样进 generation；stop 没有 flag，只来自 profile。
  const bare = harnessOptionsFromProfile(parseChat([]), '.harness', {}, profile)
  assert.deepEqual(bare.generation, {
    reasoningEffort: 'low',
    maxTokens: 1024,
    temperature: 0.2,
    stop: ['END'],
  })

  // 只给 --max-tokens：其余字段（含 stop）仍来自 profile。
  const partial = harnessOptionsFromProfile(parseChat(['--max-tokens', '64']), '.harness', {}, profile)
  assert.deepEqual(partial.generation, {
    reasoningEffort: 'low',
    maxTokens: 64,
    temperature: 0.2,
    stop: ['END'],
  })

  // 三个都给：flag 全量覆盖三个标量，stop 仍来自 profile。
  const all = harnessOptionsFromProfile(
    parseChat(['--reasoning-effort', 'max', '--max-tokens', '32', '--temperature', '0']),
    '.harness',
    {},
    profile,
  )
  assert.deepEqual(all.generation, {
    reasoningEffort: 'max',
    maxTokens: 32,
    temperature: 0,
    stop: ['END'],
  })
})

test('3) 三个 flag 在解析期拒绝非法值，run 子命令同口径', () => {
  assert.throws(() => parseChat(['--reasoning-effort', '']), /--reasoning-effort must be a non-empty string/)
  assert.throws(() => parseChat(['--max-tokens', '0']), /--max-tokens must be a positive integer/)
  assert.throws(() => parseChat(['--max-tokens', '1.5']), /--max-tokens must be a positive integer/)
  assert.throws(() => parseChat(['--temperature', '2.5']), /--temperature must be a number within \[0,2\]/)
  assert.throws(() => parseChat(['--temperature', '-0.1']), /--temperature must be a number within \[0,2\]/)

  const run = parseRun(['hello', '--reasoning-effort', 'low', '--max-tokens', '128', '--temperature', '1'])
  assert.equal(run.reasoningEffort, 'low')
  assert.equal(run.maxTokens, 128)
  assert.equal(run.temperature, 1)
  assert.throws(() => parseRun(['hello', '--temperature', '3']), /--temperature must be a number within \[0,2\]/)
})
