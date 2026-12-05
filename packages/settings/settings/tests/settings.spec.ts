/**
 * 设置的契约测试：默认空、写入/合并、删除、未知键与损坏 JSON。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadSettings, saveSettings, unsetSetting } from '../src/index.ts'

test('1) 没有文件时返回空设置', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-settings-'))
  assert.deepEqual(await loadSettings(home), {})
})

test('2) 写入、合并与删除', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-settings-'))
  await saveSettings(home, { provider: 'deepseek', model: 'deepseek-chat' })
  await saveSettings(home, { cwd: '/tmp/work' })
  assert.deepEqual(await loadSettings(home), {
    provider: 'deepseek',
    model: 'deepseek-chat',
    cwd: '/tmp/work',
  })
  const afterUnset = await unsetSetting(home, 'model')
  assert.deepEqual(afterUnset, { provider: 'deepseek', cwd: '/tmp/work' })
})

test('3) 未知键与损坏 JSON 报错', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-settings-'))
  await writeFile(join(home, 'settings.json'), JSON.stringify({ nope: 'x' }), 'utf8')
  await assert.rejects(() => loadSettings(home), /unknown setting/)
  await writeFile(join(home, 'settings.json'), '{', 'utf8')
  await assert.rejects(() => loadSettings(home), /not valid JSON/)
})

test('4) 非字符串值报错', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-settings-'))
  await writeFile(join(home, 'settings.json'), JSON.stringify({ model: 3 }), 'utf8')
  await assert.rejects(() => loadSettings(home), /must be a non-empty string/)
})
