/**
 * 预设的契约测试：列表、读取、缺失、空文件与非法名字。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPreset, loadPresets } from '../src/index.ts'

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

test('1) 列出非空的 .md 预设', async () => {
  const dir = await home()
  const presets = await loadPresets(dir)
  assert.deepEqual(presets.map((preset) => preset.name), ['coder'])
  assert.match(presets[0]?.content ?? '', /concise coding agent/)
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

test('4) 没有预设目录时列表为空', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-preset-empty-'))
  assert.deepEqual(await loadPresets(dir), [])
})
