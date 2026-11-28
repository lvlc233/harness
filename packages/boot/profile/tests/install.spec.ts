/**
 * profile 目录安装流与 engines 兼容检查的契约测试。
 *
 * 安装用例真的调用本机 npm（不加 pnpm）：临时 home + 临时本地 fixture 包，
 * 全程离线，`--ignore-scripts`，不联网。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  checkBundleEngines,
  ensureProfilePackage,
  installBundle,
  listProfileBundles,
  loadBundles,
  removeBundle,
  absoluteLocalSpec,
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
 * 写一个本地 fixture bundle 包：ESM、导出一行 id 为 `x` 的 profileBundle，可选 engines。
 * @param root - 放 fixture 的目录。
 * @param dirName - fixture 子目录名。
 * @param name - 包名。
 * @param engines - `engines.newHarness` 的值；省略表示不声明。
 * @returns fixture 目录。
 */
async function writeFixture(
  root: string,
  dirName: string,
  name: string,
  engines?: string,
): Promise<string> {
  const dir = join(root, dirName)
  await mkdir(dir, { recursive: true })
  const pkg = {
    name,
    version: '0.0.1',
    type: 'module',
    exports: './index.js',
    ...(engines === undefined ? {} : { engines: { newHarness: engines } }),
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  await writeFile(join(dir, 'index.js'), 'export const profileBundle = { rows: [{ id: "x", mount() {} }] }\n', 'utf8')
  return dir
}

/**
 * 读 profile 目录里的 package.json。
 * @param profileDir - profile 目录。
 * @returns 解析后的清单。
 */
async function readProfilePackage(profileDir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
}

test('1) checkBundleEngines：未声明=兼容、匹配=兼容、不匹配与非法 range 给 reason', () => {
  assert.deepEqual(checkBundleEngines({}, '0.1.0'), { ok: true })
  assert.deepEqual(checkBundleEngines({ name: '@fixture/x', version: '1.0.0' }, '0.1.0'), { ok: true })
  assert.deepEqual(checkBundleEngines({ engines: { node: '>=22' } }, '0.1.0'), { ok: true })
  assert.deepEqual(checkBundleEngines({ engines: { newHarness: '>=0.1.0' } }, '0.1.0'), { ok: true })

  const mismatch = checkBundleEngines({ engines: { newHarness: '>=9.0.0' } }, '0.1.0')
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.ok === false ? mismatch.reason : '', /">=9\.0\.0"/)
  assert.match(mismatch.ok === false ? mismatch.reason : '', /host is 0\.1\.0/)

  const invalid = checkBundleEngines({ engines: { newHarness: 'not a range' } }, '0.1.0')
  assert.equal(invalid.ok, false)
  assert.match(invalid.ok === false ? invalid.reason : '', /not a valid semver range/)
})

test('2) ensureProfilePackage 写最小 package.json，已有则不动', async () => {
  const root = await tempDir('harness-profile-pkg-')
  const fresh = join(root, 'profiles', 'demo')
  const first = await ensureProfilePackage(fresh, 'demo')
  assert.equal(first.created, true)
  assert.deepEqual(JSON.parse(await readFile(first.path, 'utf8')), {
    name: 'new-harness-profile-demo',
    private: true,
    type: 'module',
  })

  const existing = join(root, 'profiles', 'other')
  await mkdir(existing, { recursive: true })
  await writeFile(join(existing, 'package.json'), JSON.stringify({ name: '@fixture/custom', version: '1.2.3' }), 'utf8')
  const second = await ensureProfilePackage(existing, 'other')
  assert.equal(second.created, false)
  assert.deepEqual(JSON.parse(await readFile(second.path, 'utf8')), { name: '@fixture/custom', version: '1.2.3' })
})

test('3) npm 安装闭环：写 dependency 与 bundles、loadBundles 从 profile 目录加载、remove 清干净', async () => {
  const root = await tempDir('harness-profile-install-')
  const fixtureDir = await writeFixture(join(root, 'fixtures'), 'bundle-x', '@fixture/bundle-x', '>=0.1.0')
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'demo')

  const installed = await installBundle({
    home,
    profile: 'demo',
    spec: fixtureDir,
    packageManager: 'npm',
    hostVersion: '0.1.0',
  })
  assert.equal(installed.name, '@fixture/bundle-x')
  assert.equal(installed.version, '0.0.1')
  assert.equal(installed.engines, '>=0.1.0')

  const pkg = await readProfilePackage(profileDir)
  assert.equal(typeof (pkg.dependencies as Record<string, string>)['@fixture/bundle-x'], 'string')

  const bundles = await listProfileBundles(home, 'demo')
  assert.ok(bundles.includes('@fixture/bundle-x'))
  // 安装是追加：默认的 core/tools/host 不能被替换掉。
  assert.ok(bundles.includes('@new-harness/bundle-core'))

  const loaded = await loadBundles(['@fixture/bundle-x'], { baseDir: profileDir, hostVersion: '0.1.0' })
  assert.deepEqual(loaded[0]?.rows.map((row) => row.id), ['x'])

  // loadBundles 自己也要挡住不兼容的 bundle，错误里带包名、版本与 range。
  await assert.rejects(
    () => loadBundles(['@fixture/bundle-x'], { baseDir: profileDir, hostVersion: '0.0.5' }),
    /cannot load bundle "@fixture\/bundle-x"@0\.0\.1: requires engines\.newHarness ">=0\.1\.0" but the host is 0\.0\.5/,
  )

  assert.equal(
    await removeBundle({ home, profile: 'demo', name: '@fixture/bundle-x', packageManager: 'npm' }),
    true,
  )
  const after = await readProfilePackage(profileDir)
  assert.equal((after.dependencies as Record<string, string> | undefined)?.['@fixture/bundle-x'], undefined)
  const afterBundles = await listProfileBundles(home, 'demo')
  assert.equal(afterBundles.includes('@fixture/bundle-x'), false)
  // 再删一次：清单里已经没有它，返回 false。
  assert.equal(
    await removeBundle({ home, profile: 'demo', name: '@fixture/bundle-x', packageManager: 'npm' }),
    false,
  )
})

test('4) engines 不兼容时安装回滚：dependency 与 bundles 都不留痕', async () => {
  const root = await tempDir('harness-profile-engines-')
  const fixtureDir = await writeFixture(join(root, 'fixtures'), 'bundle-bad', '@fixture/bundle-bad', '>=9.0.0')
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'demo')

  await assert.rejects(
    () => installBundle({ home, profile: 'demo', spec: fixtureDir, packageManager: 'npm', hostVersion: '0.1.0' }),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /@fixture\/bundle-bad/)
      assert.match(error.message, /@0\.0\.1/)
      assert.match(error.message, />=9\.0\.0/)
      assert.match(error.message, /rolled back/)
      return true
    },
  )

  const pkg = await readProfilePackage(profileDir)
  assert.equal((pkg.dependencies as Record<string, string> | undefined)?.['@fixture/bundle-bad'], undefined)
  const bundles = await listProfileBundles(home, 'demo')
  assert.equal(bundles.includes('@fixture/bundle-bad'), false)
})

test('5) 相对路径 spec 按调用方 cwd 绝对化，包名与 scope 原样保留', () => {
  const cwd = tmpdir()
  assert.equal(absoluteLocalSpec('tmp/bundle', cwd), resolve(cwd, 'tmp/bundle'))
  assert.equal(absoluteLocalSpec('./bundle', cwd), resolve(cwd, './bundle'))
  assert.equal(absoluteLocalSpec('@scope/name', cwd), '@scope/name')
  assert.equal(absoluteLocalSpec('lodash', cwd), 'lodash')
  assert.equal(absoluteLocalSpec('file:./bundle', cwd), 'file:' + resolve(cwd, './bundle'))
})