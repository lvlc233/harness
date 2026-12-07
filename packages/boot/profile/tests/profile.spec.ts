/**
 * profile 数据层的契约测试：基线行、覆盖/删除/未知行、选项映射、稳定 dump
 * 与错误路径。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { DEFAULT_HISTORY_BUDGET_TOKENS } from '@new-harness/compaction'
import {
  BASE_ROWS,
  DEFAULT_BUNDLE_NAMES,
  ProfileService,
  dumpProfile,
  loadProfile,
  profileDataHome,
  resolveRows,
  rowsToOptions,
} from '../src/index.ts'
import type { ProfileRow } from '../src/index.ts'

/**
 * 建一个空 home。
 * @returns home 目录。
 */
async function tempHome(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'harness-profile-'))
}

/**
 * 在 home 下写一个 profile 文件。
 * @param home - home 目录。
 * @param name - profile 名。
 * @param content - 要写入的 JSON 值；字符串按原样写入。
 * @returns 文件路径。
 */
async function writeProfile(home: string, name: string, content: unknown): Promise<string> {
  const dir = join(home, 'profiles', name)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'profile.json')
  await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8')
  return file
}

const BASE_OPTIONS = {
  route: { provider: 'deepseek', model: 'deepseek-chat' },
  environment: true,
  plugins: true,
  memory: true,
  sessionTools: true,
  sandbox: true,
  lsp: true,
  goal: true,
  schedule: true,
  feedback: true,
  subagents: true,
  team: true,
}

test('1) default 没有文件时返回基线行，映射回 createHarness 缺省', async () => {
  const home = await tempHome()
  const profile = await loadProfile(home)
  assert.equal(profile.name, 'default')
  assert.deepEqual(profile.rows, BASE_ROWS)
  assert.deepEqual(profile.warnings, [])
  assert.deepEqual(profile.bundles, DEFAULT_BUNDLE_NAMES)
  assert.deepEqual(profile.compose, [])
  assert.deepEqual(rowsToOptions(profile.rows), BASE_OPTIONS)
  // 缺省 compaction 预算与 bundle 行同源：两边都引用压缩包导出的常量。
  assert.deepEqual(
    BASE_ROWS.find((row) => row.id === 'compaction')?.config,
    { historyBudgetTokens: DEFAULT_HISTORY_BUDGET_TOKENS },
  )
})

test('2) 非 default 缺失报错并指出文件路径', async () => {
  const home = await tempHome()
  const file = join(home, 'profiles', 'coder', 'profile.json')
  await assert.rejects(() => loadProfile(home, 'coder'), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /profile "coder" not found/)
    assert.ok(error.message.includes(file), error.message)
    return true
  })
})

test('3) 用户行整行替换、disabled 删除、未知 id 只 warning', async () => {
  const home = await tempHome()
  await writeProfile(home, 'coder', {
    rows: [
      { id: 'compaction', config: { historyBudgetTokens: 12_000 } },
      { id: 'memory', disabled: true },
      { id: 'no-such-row', config: { enabled: false } },
      // 重试策略已移到 llm.json，旧清单里的 retries 行按未知行忽略。
      { id: 'retries', config: { retries: 2 } },
    ],
  })
  const profile = await loadProfile(home, 'coder')
  const options = rowsToOptions(profile.rows)
  // compaction 行不再贡献 `createHarness` 选项：config 整行替换后随覆盖链交给
  // bundle 的 compaction 行。
  assert.equal('compaction' in options, false)
  assert.equal('maxHistoryChars' in options, false)
  assert.deepEqual(
    profile.rowOverrides?.find((override) => override.id === 'compaction')?.config,
    { historyBudgetTokens: 12_000 },
  )
  // disabled 删除：最终行里没有 memory，也不会贡献选项。
  assert.equal(profile.rows.some((row) => row.id === 'memory'), false)
  assert.equal('memory' in options, false)
  // 未知 id 被忽略并写 warning。
  assert.equal(profile.rows.some((row) => row.id === 'no-such-row'), false)
  assert.ok(profile.warnings.some((warning) => warning.includes('unknown row "no-such-row"')))
  assert.equal(profile.rows.some((row) => row.id === 'retries'), false)
  assert.ok(profile.warnings.some((warning) => warning.includes('unknown row "retries"')))
})

test('3c) compaction 的旧键在解析期拒绝，错误点名文件与行号', async () => {
  const home = await tempHome()
  const file = await writeProfile(home, 'coder', {
    rows: [{ id: 'compaction', config: { strategy: 'summary', maxHistoryChars: 24_000 } }],
  })
  await assert.rejects(() => loadProfile(home, 'coder'), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /unknown key "strategy"/)
    assert.ok(error.message.includes(file), error.message)
    return true
  })
})

test('3b) compose 的已知行 config 拼错键直接报错', async () => {
  const home = await tempHome()
  await writeProfile(home, 'coder', {
    compose: [{ id: 'sandbox', config: { aces: 'read-only' } }],
  })
  await assert.rejects(() => loadProfile(home, 'coder'), /aces|unknown/)
})

test('4) rowsToOptions 映射 sandbox、team/subagents 与 system-prompt', () => {
  const rows: readonly ProfileRow[] = [
    { id: 'sandbox', config: { enabled: false } },
    { id: 'team', config: { enabled: false } },
    { id: 'subagents', config: { enabled: false } },
    { id: 'system-prompt', config: { text: 'You are PROFILE.' } },
  ]
  assert.deepEqual(rowsToOptions(rows), {
    sandbox: false,
    team: false,
    subagents: false,
    systemPrompt: 'You are PROFILE.',
  })

  const windowsLow = rowsToOptions([
    { id: 'sandbox', config: { enabled: true, kind: 'windows-low', deny: ['rm -rf'] } },
  ])
  assert.equal(windowsLow.sandbox, 'windows-low')
  assert.deepEqual(windowsLow.sandboxDeny, ['rm -rf'])

  const local = rowsToOptions([{ id: 'sandbox', config: { enabled: true, kind: 'local' } }])
  assert.equal(local.sandbox, true)

  // kind os：OS 级 provider 由行 config 传给 bundle；本地 subprocess 后端保持默认，
  // 避免把 windows-low 的受限 subprocess 套在自带 runner 的 OS provider 外面。
  const os = rowsToOptions([{ id: 'sandbox', config: { enabled: true, kind: 'os', access: 'read-only' } }])
  assert.equal(os.sandbox, true)
  assert.throws(
    () => rowsToOptions([{ id: 'sandbox', config: { kind: 'os', access: 'sometimes' } }]),
    /config\.access must be/,
  )
  assert.throws(
    () => rowsToOptions([{ id: 'sandbox', config: { kind: 'container' } }]),
    /config\.kind must be/,
  )
})

test('5) dumpProfile 稳定：行顺序与对象键顺序不影响输出', async () => {
  const home = await tempHome()
  await writeProfile(home, 'a', {
    name: 'stable',
    rows: [
      { id: 'route', config: { model: 'm', provider: 'p' } },
      { id: 'memory', disabled: true },
      { id: 'goal', config: { enabled: false } },
    ],
  })
  await writeProfile(home, 'b', {
    name: 'stable',
    rows: [
      { id: 'goal', config: { enabled: false } },
      { id: 'memory', disabled: true },
      { id: 'route', config: { provider: 'p', model: 'm' } },
    ],
  })
  const first = dumpProfile(await loadProfile(home, 'a'))
  const second = dumpProfile(await loadProfile(home, 'b'))
  assert.equal(first, second)
  const parsed = JSON.parse(first) as { name: string; rows: Array<{ id: string }>; warnings: string[] }
  assert.equal(parsed.name, 'stable')
  assert.deepEqual(parsed.rows.map((row) => row.id), [...parsed.rows.map((row) => row.id)].sort())
  assert.deepEqual(parsed.warnings, [])
  assert.match(first, /"provider": "p"/)
})

test('6) 坏 JSON 与坏 config 报错，都带文件路径与行位置', async () => {
  const home = await tempHome()
  const broken = await writeProfile(home, 'broken', '{')
  await assert.rejects(() => loadProfile(home, 'broken'), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /not valid JSON/)
    assert.ok(error.message.includes(broken), error.message)
    return true
  })

  const badConfig = await writeProfile(home, 'bad-config', {
    rows: [{ id: 'memory', config: { enabled: 'yes' } }],
  })
  await assert.rejects(() => loadProfile(home, 'bad-config'), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.ok(error.message.includes(badConfig), error.message)
    assert.match(error.message, /rows\[0\] \(id "memory"\)/)
    assert.match(error.message, /config\.enabled must be a boolean/)
    return true
  })

  await assert.rejects(
    () => loadProfile(home, 'bad-config'),
    /must be a boolean/,
  )
  await assert.rejects(() => loadProfile(home, 'not a name'), /invalid profile name/)
})

test('7) 未知 config 键报错；bundles/compose 形状非法报错，合法时原样保留', async () => {
  const home = await tempHome()
  await writeProfile(home, 'typo', { rows: [{ id: 'plugins', config: { enable: false } }] })
  await assert.rejects(() => loadProfile(home, 'typo'), /unknown config key "enable"/)

  const badBundles = await writeProfile(home, 'bad-bundles', { bundles: 'base' })
  await assert.rejects(() => loadProfile(home, 'bad-bundles'), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.ok(error.message.includes(badBundles), error.message)
    assert.match(error.message, /bundles must be an array/)
    return true
  })
  await writeProfile(home, 'empty-bundle', { bundles: [''] })
  await assert.rejects(() => loadProfile(home, 'empty-bundle'), /bundles\[0\] must be a non-empty string/)

  await writeProfile(home, 'bad-compose', { compose: [{ id: 'web', insert: { before: 'a', after: 'b' } }] })
  await assert.rejects(() => loadProfile(home, 'bad-compose'), /one of "before"\/"after"/)
  await writeProfile(home, 'empty-insert', { compose: [{ id: 'web', insert: {} }] })
  await assert.rejects(() => loadProfile(home, 'empty-insert'), /must have "before" or "after"/)
  await writeProfile(home, 'bad-compose-id', { compose: [{ id: '' }] })
  await assert.rejects(() => loadProfile(home, 'bad-compose-id'), /compose\[0\]\.id must be a non-empty string/)

  await writeProfile(home, 'layered', {
    bundles: ['@new-harness/bundle-core', '@new-harness/bundle-tools'],
    compose: [{ id: 'web', disabled: true }],
    rows: [{ id: 'goal', config: { enabled: false } }],
  })
  const profile = await loadProfile(home, 'layered')
  assert.deepEqual(profile.bundles, ['@new-harness/bundle-core', '@new-harness/bundle-tools'])
  assert.deepEqual(profile.compose, [{ id: 'web', disabled: true }])
  assert.deepEqual(profile.warnings, [])
  assert.equal(rowsToOptions(profile.rows).goal, false)
  // dump 带 bundles/compose：组装输入不能在同一份内容的不同 dump 里丢掉。
  const dumped = JSON.parse(dumpProfile(profile)) as {
    bundles: string[]
    compose: Array<{ id: string }>
  }
  assert.deepEqual(dumped.bundles, [...profile.bundles])
  assert.deepEqual(dumped.compose.map((entry) => entry.id), ['web'])
})

test('8) 重复行 warning，最后一次声明生效', async () => {
  const home = await tempHome()
  await writeProfile(home, 'twice', {
    rows: [
      { id: 'team', config: { enabled: false } },
      { id: 'team', config: { enabled: true } },
    ],
  })
  const profile = await loadProfile(home, 'twice')
  assert.ok(profile.warnings.some((warning) => warning.includes('duplicate row "team"')))
  assert.equal(rowsToOptions(profile.rows).team, true)
})

test('9) resolveRows：基线顺序、disabled 删除、未知 id warning', () => {
  const resolved = resolveRows(
    [
      { id: 'a', config: { enabled: true } },
      { id: 'environment', config: { enabled: true } },
      { id: 'team', config: { enabled: true } },
    ],
    [
      { id: 'team', config: { enabled: false } },
      { id: 'environment', disabled: true },
      { id: 'zzz' },
    ],
  )
  assert.deepEqual(resolved.rows.map((row) => row.id), ['a', 'team'])
  assert.equal(resolved.rows[1]?.config?.enabled, false)
  assert.ok(resolved.warnings.some((warning) => warning.includes('unknown row "zzz"')))
})

test('10) ProfileService 挂载为 ctx.profile，dump 与纯函数一致', async () => {
  const home = await tempHome()
  await writeProfile(home, 'service', { rows: [{ id: 'memory', disabled: true }] })
  const resolved = await loadProfile(home, 'service')
  const ctx = new Context()
  const service = new ProfileService(ctx, resolved)
  // Cordis 通过自己的访问器暴露 service，不保证拿到同一个对象引用。
  assert.equal(ctx.profile.dump(), dumpProfile(resolved))
  assert.deepEqual(ctx.profile.options, service.options)
  assert.equal(service.options.memory, undefined)
  assert.equal(service.dump(), dumpProfile(resolved))
})

test('11) profileDataHome：default 用 base home，其它 profile 用自己的目录且不建目录', () => {
  // 用未创建的路径，证明只拼字符串、不建目录。
  const baseHome = join(tmpdir(), `harness-profile-data-${process.pid}-${Date.now()}`)
  assert.equal(profileDataHome(baseHome), baseHome)
  assert.equal(profileDataHome(baseHome, 'default'), baseHome)

  const custom = profileDataHome(baseHome, 'demo')
  assert.equal(custom, join(baseHome, 'profiles', 'demo'))
  assert.equal(existsSync(custom), false)
  assert.equal(existsSync(join(baseHome, 'profiles')), false)

  // 名字仍按 profile 名的规则校验，避免拼出逃逸目录。
  assert.throws(() => profileDataHome(baseHome, '../demo'), /invalid profile name/)
})

test('12) loadProfile 给出 profile 自己的目录，default 即使没有文件也有路径', async () => {
  const home = await tempHome()
  const implicit = await loadProfile(home)
  assert.equal(implicit.dir, join(home, 'profiles', 'default'))

  await writeProfile(home, 'demo', { rows: [] })
  const demo = await loadProfile(home, 'demo')
  assert.equal(demo.dir, join(home, 'profiles', 'demo'))
  assert.equal(demo.dir, profileDataHome(home, 'demo'))
})

test('13) route 行支持生成参数：映射到 generation，缺省时不出现该字段', async () => {
  const home = await tempHome()
  await writeProfile(home, 'tuned', {
    rows: [{
      id: 'route',
      config: {
        provider: 'openai',
        model: 'gpt-x',
        reasoningEffort: 'high',
        maxTokens: 2048,
        temperature: 0.3,
        stop: ['END'],
      },
    }],
  })
  const tuned = await loadProfile(home, 'tuned')
  const options = rowsToOptions(tuned.rows)
  assert.deepEqual(options.route, { provider: 'openai', model: 'gpt-x' })
  assert.deepEqual(options.generation, {
    reasoningEffort: 'high',
    maxTokens: 2048,
    temperature: 0.3,
    stop: ['END'],
  })

  // 基线 route 行没有生成参数：generation 不出现，全部交给 provider/模型默认。
  const plain = await loadProfile(home)
  assert.equal(rowsToOptions(plain.rows).generation, undefined)
})

test('14) route 行的生成参数写坏时在解析期报错并点名字段', async () => {
  const home = await tempHome()
  await writeProfile(home, 'bad-max', {
    rows: [{ id: 'route', config: { provider: 'p', model: 'm', maxTokens: 0 } }],
  })
  await assert.rejects(() => loadProfile(home, 'bad-max'), /config\.maxTokens must be a positive integer/)

  await writeProfile(home, 'bad-temp', {
    rows: [{ id: 'route', config: { provider: 'p', model: 'm', temperature: 2.5 } }],
  })
  await assert.rejects(() => loadProfile(home, 'bad-temp'), /config\.temperature must be a number within \[0,2\]/)

  await writeProfile(home, 'bad-effort', {
    rows: [{ id: 'route', config: { provider: 'p', model: 'm', reasoningEffort: '' } }],
  })
  await assert.rejects(() => loadProfile(home, 'bad-effort'), /config\.reasoningEffort must be a non-empty string/)

  await writeProfile(home, 'bad-stop', {
    rows: [{ id: 'route', config: { provider: 'p', model: 'm', stop: [''] } }],
  })
  await assert.rejects(
    () => loadProfile(home, 'bad-stop'),
    /config\.stop must be an array of non-empty strings/,
  )

  await writeProfile(home, 'empty-stop', {
    rows: [{ id: 'route', config: { provider: 'p', model: 'm', stop: [] } }],
  })
  await assert.rejects(
    () => loadProfile(home, 'empty-stop'),
    /config\.stop must be a non-empty array of non-empty strings/,
  )

  await writeProfile(home, 'blank-stop', {
    rows: [{ id: 'route', config: { provider: 'p', model: 'm', stop: ['  '] } }],
  })
  await assert.rejects(
    () => loadProfile(home, 'blank-stop'),
    /config\.stop must be a non-empty array of non-empty strings/,
  )
})
