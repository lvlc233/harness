/**
 * `syncProfile()` 与卸载清理的契约测试。
 *
 * 安装用例真的调用本机 npm：临时 home + 临时本地 fixture 包，全程离线，
 * `--ignore-scripts`。换机器/丢 node_modules 后按清单恢复是这条路径的意义，
 * 所以断言落在“解析得到/解析不到”和 lock 文件内容上，而不是 npm 的输出。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  installBundle,
  listProfileBundles,
  loadBundles,
  removeBundle,
  syncProfile,
} from '../src/index.ts'

/**
 * 建一个临时目录。
 * @param prefix - 临时目录前缀。
 * @returns 目录绝对路径。
 */
async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix))
}

/**
 * 写一个本地 fixture bundle 包：ESM、导出一行 id 为 `x` 的 profileBundle。
 * @param root - 放 fixture 的目录。
 * @param dirName - fixture 子目录名。
 * @param name - 包名。
 * @returns fixture 目录。
 */
async function writeFixture(root: string, dirName: string, name: string): Promise<string> {
  const dir = join(root, dirName)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name,
    version: '0.0.1',
    type: 'module',
    exports: './index.js',
  }, null, 2) + '\n', 'utf8')
  await writeFile(join(dir, 'index.js'), 'export const profileBundle = { rows: [{ id: "x", mount() {} }] }\n', 'utf8')
  return dir
}

test('1) 丢了 node_modules 后 sync 按清单恢复，bundle 重新可加载', async () => {
  const root = await tempDir('harness-profile-sync-')
  const fixtureDir = await writeFixture(join(root, 'fixtures'), 'bundle-sync', '@fixture/bundle-sync')
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'demo')

  const installed = await installBundle({ home, profile: 'demo', spec: fixtureDir, packageManager: 'npm', hostVersion: '0.1.0' })
  assert.equal(installed.name, '@fixture/bundle-sync')
  await rm(join(profileDir, 'node_modules'), { recursive: true, force: true })
  assert.equal(existsSync(join(profileDir, 'node_modules')), false)

  const synced = await syncProfile(home, 'demo', { packageManager: 'npm' })
  assert.ok(synced.installed.includes('@fixture/bundle-sync'), `sync 应恢复 fixture: ${synced.installed.join(',')}`)
  assert.equal(
    synced.warnings.some((warning) => warning.includes('@fixture/bundle-sync')),
    false,
    `恢复成功的 bundle 不该有 warning: ${synced.warnings.join(' | ')}`,
  )

  // 恢复后 dump-config 那条路（loadBundles + resolveComposeRows）能真正加载它。
  const bundles = await loadBundles(['@fixture/bundle-sync'], { baseDir: profileDir, hostVersion: '0.1.0' })
  assert.deepEqual(bundles[0]?.rows.map((row) => row.id), ['x'])
})

test('2) 清单里的 bundle 解析不到时 sync 只给 warning，不崩', async () => {
  const root = await tempDir('harness-profile-sync-missing-')
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'demo')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'profile.json'), JSON.stringify({
    name: 'demo',
    bundles: ['@fixture/bundle-missing'],
  }, null, 2) + '\n', 'utf8')

  const synced = await syncProfile(home, 'demo', { packageManager: 'npm' })
  assert.deepEqual(synced.installed, [])
  assert.equal(synced.warnings.some((warning) => warning.includes('@fixture/bundle-missing')), true)
})

test('3) remove 之后 package-lock 与空 scope 目录都不留残渣', async () => {
  const root = await tempDir('harness-profile-remove-clean-')
  const fixtureDir = await writeFixture(join(root, 'fixtures'), 'bundle-gone', '@fixture/bundle-gone')
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'demo')

  await installBundle({ home, profile: 'demo', spec: fixtureDir, packageManager: 'npm', hostVersion: '0.1.0' })
  const lockFile = join(profileDir, 'package-lock.json')
  assert.match(await readFile(lockFile, 'utf8'), /@fixture\/bundle-gone/)

  assert.equal(await removeBundle({ home, profile: 'demo', name: '@fixture/bundle-gone', packageManager: 'npm' }), true)

  const lock = await readFile(lockFile, 'utf8')
  assert.equal(lock.includes('@fixture/bundle-gone'), false, `lock 里仍有已卸载包: ${lock}`)
  assert.equal(lock.includes('extraneous'), false, `lock 里仍有 extraneous 条目: ${lock}`)
  assert.equal(existsSync(join(profileDir, 'node_modules', '@fixture')), false)
  assert.equal((await listProfileBundles(home, 'demo')).includes('@fixture/bundle-gone'), false)
})
