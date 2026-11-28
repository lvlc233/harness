/**
 * profile `entry` 的契约测试：缺省、五个合法值、非法值报错，以及 dumpProfile
 * 是否带出 entry。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROFILE_ENTRIES, dumpProfile, loadProfile } from '../src/index.ts'

/**
 * 建一个空 home。
 * @returns home 目录。
 */
async function tempHome(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'harness-profile-entry-'))
}

/**
 * 在 home 下写一个 profile 文件。
 * @param home - home 目录。
 * @param name - profile 名。
 * @param content - 清单内容。
 * @returns 文件路径。
 */
async function writeProfile(home: string, name: string, content: unknown): Promise<string> {
  const dir = join(home, 'profiles', name)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'profile.json')
  await writeFile(file, JSON.stringify(content, null, 2), 'utf8')
  return file
}

test('1) entry 缺省是 chat：default 无文件与命名 profile 都没写时一样', async () => {
  const home = await tempHome()
  assert.equal((await loadProfile(home)).entry, 'chat')
  await writeProfile(home, 'demo', { rows: [] })
  assert.equal((await loadProfile(home, 'demo')).entry, 'chat')
})

test('2) 五个合法 entry 都能解析进 ResolvedProfile', async () => {
  const home = await tempHome()
  assert.deepEqual([...PROFILE_ENTRIES], ['chat', 'web', 'headless', 'sdk', 'acp'])
  for (const entry of PROFILE_ENTRIES) {
    await writeProfile(home, 'demo', { entry })
    const profile = await loadProfile(home, 'demo')
    assert.equal(profile.entry, entry)
  }
})

test('3) 非法 entry 报错：带文件路径与完整合法值列表', async () => {
  const home = await tempHome()
  const file = await writeProfile(home, 'typo', { entry: 'terminal' })
  await assert.rejects(() => loadProfile(home, 'typo'), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.ok(error.message.includes(file), error.message)
    assert.match(error.message, /entry must be one of "chat", "web", "headless", "sdk", "acp"/)
    assert.match(error.message, /got "terminal"/)
    return true
  })

  await writeProfile(home, 'number', { entry: 1 })
  await assert.rejects(() => loadProfile(home, 'number'), /entry must be one of .*, got 1/)
  await writeProfile(home, 'empty', { entry: '' })
  await assert.rejects(() => loadProfile(home, 'empty'), /got ""/)
})

test('4) dumpProfile 输出 entry：显式值与缺省 chat 都写出来', async () => {
  const home = await tempHome()
  const implicit = JSON.parse(dumpProfile(await loadProfile(home))) as { entry: string }
  assert.equal(implicit.entry, 'chat')

  await writeProfile(home, 'demo', { name: 'demo-web', entry: 'web' })
  const dumped = JSON.parse(dumpProfile(await loadProfile(home, 'demo'))) as {
    entry: string
    name: string
  }
  assert.equal(dumped.entry, 'web')
  assert.equal(dumped.name, 'demo-web')
})
