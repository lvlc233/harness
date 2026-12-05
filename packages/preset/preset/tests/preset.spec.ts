/**
 * 预设的契约测试：列表、读取、缺失、空文件与非法名字。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deletePreset, getPreset, loadPresets, readPresetFile, writePreset } from '../src/index.ts'

/**
 * 建一个带预设的 home。
 * @returns home 目录。
 */
async function home() {
  const dir = await mkdtemp(join(tmpdir(), 'harness-preset-'))
  await mkdir(join(dir, 'presets'))
  await writeFile(join(dir, 'presets', 'coder.md'), 'You are a concise coding agent.\n', 'utf8')
  await writeFile(join(dir, 'presets', 'empty.md'), '   \n', 'utf8')
  await writeFile(join(dir, 'presets', 'ignore.txt'), 'not a preset\n', 'utf8')
  return dir
}

test('1) 列出非空的 .md 预设与内置模式', async () => {
  const dir = await home()
  const presets = await loadPresets(dir)
  assert.deepEqual(presets.map((preset) => preset.name), [
    'coder',
    'plan-execute',
    'react',
    'review-critic',
    'think-gate',
  ])
  const coder = presets.find((preset) => preset.name === 'coder')
  assert.match(coder?.content ?? '', /concise coding agent/)
  assert.equal(coder?.builtin, undefined)
  assert.equal(presets.find((preset) => preset.name === 'react')?.builtin, true)
})

test('2) 读取指定预设', async () => {
  const dir = await home()
  const preset = await getPreset(dir, 'coder')
  assert.equal(preset.name, 'coder')
  assert.match(preset.path, /coder\.md$/)
})

test('3) 缺失、空文件与非法名字都报错', async () => {
  const dir = await home()
  await assert.rejects(() => getPreset(dir, 'missing'), /available: coder/)
  await assert.rejects(() => getPreset(dir, 'empty'), /is empty/)
  await assert.rejects(() => getPreset(dir, '../coder'), /invalid preset name/)
})

test('4) 没有预设目录时列出内置模式', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-preset-empty-'))
  const presets = await loadPresets(dir)
  assert.deepEqual(presets.map((preset) => preset.name), ['plan-execute', 'react', 'review-critic', 'think-gate'])
  assert.ok(presets.every((preset) => preset.builtin === true))
})

test('5) front matter 选择模型、工具与只读', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-preset-mode-'))
  await mkdir(join(dir, 'presets'))
  await writeFile(join(dir, 'presets', 'locked.md'), `---
description: Locked mode
provider: deepseek
model: mode-model
readOnlyTools: true
maxSteps: 3
sandboxDeny: ["rm "]
approval:
  deny: ["^git "]
tools:
  allow: [read_file]
  deny: [run_command]
---
You are locked down.
`, 'utf8')
  const preset = await getPreset(dir, 'locked')
  assert.equal(preset.description, 'Locked mode')
  assert.equal(preset.provider, 'deepseek')
  assert.equal(preset.model, 'mode-model')
  assert.equal(preset.readOnlyTools, true)
  assert.equal(preset.maxSteps, 3)
  assert.deepEqual(preset.approval, { deny: ['^git '] })
  assert.deepEqual(preset.tools, { allow: ['read_file'], deny: ['run_command'] })
  assert.equal(preset.content, 'You are locked down.')
})

test('6) front matter 非法字段报错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-preset-mode-'))
  await mkdir(join(dir, 'presets'))
  await writeFile(join(dir, 'presets', 'bad.md'), '---\nreadOnlyTools: "yes"\n---\nbody\n', 'utf8')
  await assert.rejects(() => getPreset(dir, 'bad'), /readOnlyTools.*boolean/)
  await writeFile(join(dir, 'presets', 'bad.md'), '---\nmaxSteps: 0\n---\nbody\n', 'utf8')
  await assert.rejects(() => getPreset(dir, 'bad'), /maxSteps.*positive/)
  await writeFile(join(dir, 'presets', 'bad.md'), '---\ntools:\n  allow: nope\n---\nbody\n', 'utf8')
  await assert.rejects(() => getPreset(dir, 'bad'), /tools.allow/)
})

test('7) rows 行覆盖：合法形状、重复 id 保留、坏 config/字段/空 id 报错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-preset-rows-'))
  await mkdir(join(dir, 'presets'))
  await writeFile(join(dir, 'presets', 'limited.md'), `---
rows:
  - id: web
    disabled: true
  - id: browser
    config:
      enabled: false
  - id: web
    disabled: true
---
limited body
`, 'utf8')
  const preset = await getPreset(dir, 'limited')
  assert.deepEqual(preset.rows, [
    { id: 'web', disabled: true },
    { id: 'browser', config: { enabled: false } },
    { id: 'web', disabled: true },
  ])

  await writeFile(join(dir, 'presets', 'bad-rows.md'), '---\nrows:\n  - id: web\n    config: nope\n---\nbody\n', 'utf8')
  await assert.rejects(() => getPreset(dir, 'bad-rows'), /rows\[0\]\.config.*mapping/)
  await writeFile(join(dir, 'presets', 'bad-rows.md'), '---\nrows:\n  - id: ""\n    disabled: true\n---\nbody\n', 'utf8')
  await assert.rejects(() => getPreset(dir, 'bad-rows'), /rows\[0\]\.id/)
  await writeFile(join(dir, 'presets', 'bad-rows.md'), '---\nrows:\n  - id: web\n    unexpected: true\n---\nbody\n', 'utf8')
  await assert.rejects(() => getPreset(dir, 'bad-rows'), /unknown field "unexpected"/)
  await writeFile(join(dir, 'presets', 'bad-rows.md'), '---\nrows:\n  - id: web\n---\nbody\n', 'utf8')
  await assert.rejects(() => getPreset(dir, 'bad-rows'), /must set "disabled" or "config"/)
})
test('6) 写入、读取原文与删除预设', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-preset-write-'))
  const content = '---\ndescription: Editor mode\nreadOnlyTools: true\n---\nYou are an editor.\n'
  const written = await writePreset(dir, 'editor', content)
  assert.equal(written.name, 'editor')
  assert.equal(written.description, 'Editor mode')
  assert.equal(await readPresetFile(dir, 'editor'), content)
  assert.ok((await loadPresets(dir)).some((preset) => preset.name === 'editor'))
  assert.equal(await deletePreset(dir, 'editor'), true)
  assert.equal(await deletePreset(dir, 'editor'), false)
  await assert.rejects(() => writePreset(dir, '../bad', content), /invalid preset name/)
  await assert.rejects(() => writePreset(dir, 'empty', '   '), /is empty/)
})