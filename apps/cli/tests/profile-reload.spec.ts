/**
 * `reloadProfileHarness()` 的契约：重载沿用当前会话，失败保留旧 harness。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reloadProfileHarness } from '../src/profile-reload.ts'

/** 测试用的最小 harness：只关心会话 id 与按 profile 行得到的能力。 */
interface FakeHarness {
  /** 该 harness 打开的会话。 */
  readonly sessionId: string
}

/**
 * 在临时 home 里写一个 profile。
 * @param home - base home。
 * @param name - profile 目录名。
 * @param rows - 清单里的行。
 * @returns profile 目录。
 */
async function writeProfile(home: string, name: string, rows: readonly unknown[]): Promise<string> {
  const dir = join(home, 'profiles', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'profile.json'), JSON.stringify({ name, rows }, null, 2), 'utf8')
  return dir
}

test('1) 重载成功：用新行重建、沿用当前会话，再释放旧 harness', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-cli-reload-'))
  await writeProfile(home, 'demo', [{ id: 'retries', config: { retries: 2 } }])
  const current: FakeHarness = { sessionId: 'session-1' }
  const disposed: FakeHarness[] = []
  const builds: Array<{ sessionId: string; rowIds: readonly string[] }> = []

  const result = await reloadProfileHarness<FakeHarness>({
    baseHome: home,
    profileName: 'demo',
    current,
    sessionId: current.sessionId,
    build: async (profile, sessionId) => {
      const rowIds = profile.rows.map((row) => row.id)
      builds.push({ sessionId, rowIds })
      return { sessionId }
    },
    dispose: async (harness) => {
      disposed.push(harness)
    },
  })

  assert.equal(result.status, 'reloaded')
  if (result.status !== 'reloaded') return
  // 重建必须拿当前会话 id，热重载不换会话；新行的 config 生效。
  assert.equal(builds.length, 1)
  assert.equal(builds[0]?.sessionId, 'session-1')
  assert.ok(builds[0]?.rowIds.includes('retries'))
  assert.equal(result.harness.sessionId, 'session-1')
  assert.equal(result.profile.name, 'demo')
  assert.deepEqual(result.warnings, [])
  assert.deepEqual(disposed, [current])
})

test('2) 清单坏了或重建抛错：保留当前 harness，不 dispose', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-cli-reload-'))
  const dir = await writeProfile(home, 'demo', [])
  await writeFile(join(dir, 'profile.json'), '{', 'utf8')
  const current: FakeHarness = { sessionId: 'session-1' }
  const disposed: FakeHarness[] = []
  let built = false

  const broken = await reloadProfileHarness<FakeHarness>({
    baseHome: home,
    profileName: 'demo',
    current,
    sessionId: current.sessionId,
    build: async () => {
      built = true
      return { sessionId: 'session-1' }
    },
    dispose: async (harness) => {
      disposed.push(harness)
    },
  })
  assert.equal(broken.status, 'failed')
  if (broken.status === 'failed') assert.match(broken.message, /not valid JSON/)
  assert.equal(built, false)
  assert.deepEqual(disposed, [] as FakeHarness[])

  // 清单合法但建 harness 抛错：同样保留旧的。
  await writeProfile(home, 'demo', [{ id: 'retries', config: { retries: 1 } }])
  const failedBuild = await reloadProfileHarness<FakeHarness>({
    baseHome: home,
    profileName: 'demo',
    current,
    sessionId: current.sessionId,
    build: async () => {
      throw new Error('no model')
    },
    dispose: async (harness) => {
      disposed.push(harness)
    },
  })
  assert.equal(failedBuild.status, 'failed')
  if (failedBuild.status === 'failed') assert.match(failedBuild.message, /no model/)
  assert.deepEqual(disposed, [] as FakeHarness[])
})
