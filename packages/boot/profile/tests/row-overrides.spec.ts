/**
 * `rows[]` 进挂载通道的契约测试：`loadProfile()` 派生 `rowOverrides`、
 * `profileOverrides()` 的 id 过滤与先后顺序、以及 `dumpConfig()` 能看见
 * `rows[]` 写的 `config`。
 *
 * 用假 bundle（不动态加载 workspace 包）：这里验的是 profile 数据层的契约，
 * 真实挂载在 `packages/bundle/base/tests/rows-config.spec.ts`。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dumpConfig, loadProfile, profileOverrides, resolveComposeRows } from '../src/index.ts'
import type { ProfileBundle, ResolvedProfile, RowMount } from '../src/index.ts'

/**
 * 建一个空 home。
 * @returns home 目录。
 */
async function tempHome(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'harness-row-overrides-'))
}

/**
 * 在 home 下写一个 profile 文件。
 * @param home - home 目录。
 * @param name - profile 名。
 * @param content - 要写入的 JSON 值。
 * @returns 文件路径。
 */
async function writeProfile(home: string, name: string, content: unknown): Promise<string> {
  const dir = join(home, 'profiles', name)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'profile.json')
  await writeFile(file, JSON.stringify(content), 'utf8')
  return file
}

/**
 * 造一个空挂载的假行。
 * @param id - 行 id。
 * @returns 假行。
 */
function row(id: string): RowMount<undefined> {
  return { id, mount: () => undefined }
}

test('1) loadProfile 只把 rows[] 里改了东西的已知行留成 rowOverrides', async () => {
  const home = await tempHome()
  await writeProfile(home, 'demo', {
    rows: [
      { id: 'sandbox', config: { enabled: false } },
      { id: 'memory', disabled: true },
      { id: 'goal' },
      { id: 'no-such-row', config: { enabled: false } },
      { id: 'route', config: { provider: 'openai', model: 'gpt-x' } },
    ],
  })
  const profile = await loadProfile(home, 'demo')
  assert.deepEqual(profile.rowOverrides, [
    { id: 'sandbox', config: { enabled: false } },
    { id: 'memory', disabled: true },
    { id: 'route', config: { provider: 'openai', model: 'gpt-x' } },
  ])
  // disabled 的行已经从最终行里删掉；补丁留在 rowOverrides 里，由组装期合并。
  assert.equal(profile.rows.some((entry) => entry.id === 'memory'), false)
})

test('2) 没有 profile.json 时 rowOverrides 是空数组', async () => {
  const home = await tempHome()
  const profile = await loadProfile(home)
  assert.deepEqual(profile.rowOverrides, [])
})

test('3) profileOverrides：按已加载行过滤、rows 在前 compose 在后、compose 胜', () => {
  const bundles: readonly ProfileBundle<undefined, undefined>[] = [
    { id: '@new-harness/bundle-fake', rows: [row('sandbox'), row('memory'), row('tool-fs')] },
  ]
  const profile: ResolvedProfile = {
    name: 'demo',
    entry: 'chat',
    bundles: ['@new-harness/bundle-fake'],
    compose: [{ id: 'sandbox', config: { kind: 'windows-low' } }],
    rowOverrides: [
      { id: 'sandbox', config: { enabled: false } },
      { id: 'memory', disabled: true },
      // bundle 里没有的行 id 只走选项通道，不该出现在覆盖链里。
      { id: 'route', config: { provider: 'openai', model: 'gpt-x' } },
    ],
    rows: [],
    warnings: [],
  }

  const overrides = profileOverrides(bundles, profile)
  assert.deepEqual(overrides.map((override) => override.id), ['sandbox', 'memory', 'sandbox'])

  const composed = resolveComposeRows(bundles, overrides)
  // memory 被删；sandbox 的 config 是 compose 写的（后应用）。
  assert.deepEqual(composed.rows.map((entry) => entry.id), ['sandbox', 'tool-fs'])
  assert.deepEqual(composed.rows[0]?.config, { kind: 'windows-low' })
  assert.deepEqual(composed.warnings, [])

  // dump-config 打印的就是挂载结果：rows 写的 config 必须看得见。
  const parsed = JSON.parse(dumpConfig(profile, composed)) as {
    rows: Array<{ id: string; config?: Readonly<Record<string, unknown>> }>
  }
  assert.deepEqual(parsed.rows, [
    { id: 'sandbox', config: { kind: 'windows-low' } },
    { id: 'tool-fs' },
  ])
})

test('4) 没有 profile 时覆盖链为空', () => {
  const bundles: readonly ProfileBundle<undefined, undefined>[] = [
    { id: '@new-harness/bundle-fake', rows: [row('sandbox')] },
  ]
  assert.deepEqual(profileOverrides(bundles, undefined), [])
})
