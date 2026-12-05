/**
 * 模式包的契约测试：内置模式的能力/组织/策略、文件解析与校验、覆盖与读写。
 *
 * 模式是能力组织契约：不出现 skeleton、节点、provider、模型或工具的具体绑定。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CHAT_MODE,
  DEFAULT_MODE_ID,
  PLAN_EXECUTE_MODE,
  REACT_MODE,
  assertOrganizationCapabilities,
  builtinMode,
  formatMode,
  loadMode,
  loadModes,
  normalizeMode,
  parseMode,
  writeMode,
} from '../src/index.ts'
import type { AgentMode } from '../src/index.ts'

/**
 * 压出模式的组织方式与能力键，便于断言契约形状。
 * @param mode - 模式。
 * @returns 组织方式与能力类型列表。
 */
function chatShape(mode: AgentMode): { kind: string; capabilities: string[] } {
  return { kind: mode.organization.kind, capabilities: Object.keys(mode.capabilities) }
}

test('1) 内置模式：chat 单次推理、react 工具循环、plan-execute 顺序组合', () => {
  assert.equal(DEFAULT_MODE_ID, 'react')
  assert.equal(builtinMode('chat')?.id, 'chat')
  assert.equal(builtinMode('missing'), undefined)

  assert.deepEqual(chatShape(CHAT_MODE), { kind: 'single', capabilities: ['model'] })
  assert.deepEqual(chatShape(REACT_MODE), { kind: 'tool-loop', capabilities: ['model', 'tools'] })
  assert.deepEqual(
    PLAN_EXECUTE_MODE.organization.kind === 'sequence'
      ? PLAN_EXECUTE_MODE.organization.phases.map((phase) => [phase.id, phase.organization.kind])
      : [],
    [['plan', 'single'], ['execute', 'tool-loop']],
  )
  // 计划是独立会话策略，不是模式的默认策略：plan-execute 只由 sequence 表达。
  assert.equal(PLAN_EXECUTE_MODE.policies, undefined)
  assert.equal(REACT_MODE.policies, undefined)
  // 三种内置模式都能通过组织方式检查。
  for (const mode of [CHAT_MODE, REACT_MODE, PLAN_EXECUTE_MODE]) assertOrganizationCapabilities(mode)
})

test('2) 文本格式往返：front matter 只含契约字段，正文成为 prompt', () => {
  for (const mode of [CHAT_MODE, REACT_MODE, PLAN_EXECUTE_MODE]) {
    const text = formatMode(mode)
    assert.match(text, /^---\n/)
    assert.match(text, /\n---\n/)
    const parsed = parseMode(text, 'fixture.md')
    assert.deepEqual(parsed, mode)
    assert.equal(parsed.prompt, mode.prompt)
  }
})

test('3) 旧实现字段与未知字段失败关闭', () => {
  const header = (extra: string): string => `---\nid: react\n${extra}\n---\nprompt\n`
  for (const field of ['skeleton: []', 'nodes:\n  - id: a', 'provider: deepseek', 'model: deepseek-chat', 'tools: [run_command]']) {
    assert.throws(() => parseMode(header(field), 'bad.md'), /unknown field/, field)
  }
  assert.throws(() => parseMode('no front matter', 'bad.md'), /must start with a front matter block/)
  assert.throws(
    () => parseMode('---\nid: react\ncapabilities: {}\n---\nprompt', 'bad.md'),
    /organization is required/,
  )
  assert.throws(
    () => parseMode('---\nid: react\nprompt: body duplicate\ncapabilities: {}\norganization: single\n---\n', 'bad.md'),
    /prompt belongs in the body/,
  )
})

test('4) 能力表与 id 校验', () => {
  assert.throws(
    () => normalizeMode({ id: 'Bad Name', capabilities: {}, organization: 'single' }),
    /lower-case kebab-case/,
  )
  assert.throws(
    () => normalizeMode({ id: 'x', capabilities: { model: { required: 'yes' } }, organization: 'single' }),
    /required must be a boolean/,
  )
  assert.throws(
    () => normalizeMode({ id: 'x', capabilities: { internet: { required: true } }, organization: 'single' }),
    /unknown capability/,
  )
  assert.throws(
    () => normalizeMode({ id: 'x', capabilities: { model: { required: true } }, organization: 'graph' }),
    /organization must be/,
  )
})

test('5) 组织方式所需能力缺失时失败关闭', () => {
  const noTools = normalizeMode({
    id: 'tool-loop-only',
    capabilities: { model: { required: true } },
    organization: 'tool-loop',
  })
  assert.throws(() => assertOrganizationCapabilities(noTools), /requires the "tools" capability/)

  const singleNeedsTools = normalizeMode({
    id: 'single-tools',
    capabilities: { model: { required: true }, tools: { required: true } },
    organization: 'single',
  })
  assert.throws(() => assertOrganizationCapabilities(singleNeedsTools), /cannot require the "tools" capability/)

  const sequenceMissingTools = normalizeMode({
    id: 'sequence-tools',
    capabilities: { model: { required: true } },
    organization: {
      kind: 'sequence',
      phases: [
        { id: 'plan', organization: 'single' },
        { id: 'execute', organization: 'tool-loop' },
      ],
    },
  })
  assert.throws(() => assertOrganizationCapabilities(sequenceMissingTools), /requires the "tools" capability/)
})

test('6) 文件覆盖内置模式、读写与列表', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-mode-'))
  // 同名文件覆盖内置 chat。
  await writeMode(home, {
    id: 'chat',
    description: 'custom chat',
    prompt: 'CUSTOM CHAT PROMPT.',
    capabilities: { model: { required: true } },
    organization: { kind: 'single' },
  })
  const text = await readFile(join(home, 'modes', 'chat.md'), 'utf8')
  assert.match(text, /CUSTOM CHAT PROMPT/)

  const loaded = await loadMode(home, 'chat')
  assert.equal(loaded.prompt, 'CUSTOM CHAT PROMPT.')
  assert.equal((await loadMode(home, 'react')).id, 'react')

  // 自定义模式追加进列表，内置仍按缺省缺文件回落。
  await writeFile(join(home, 'modes', 'review.md'), `---
id: review
capabilities:
  model:
    required: true
organization: single
---
Review only.
`, 'utf8')
  const all = await loadModes(home)
  assert.deepEqual(all.map((mode) => mode.id), ['chat', 'plan-execute', 'react', 'review'])

  // 文件名与 id 不一致失败。
  await writeFile(join(home, 'modes', 'wrong.md'), '---\nid: other\ncapabilities: {}\norganization: single\n---\n', 'utf8')
  await assert.rejects(() => loadMode(home, 'wrong'), /must match the file name/)
  await assert.rejects(() => loadMode(home, 'unknown'), /unknown agent mode "unknown"/)
})
