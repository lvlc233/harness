/**
 * 跨入口一致性：同一 profile + 同一显式输入，`chat` / `tui` / `web` / `sdk` /
 * `headless` 得到同一份 route / generation / preset / retries / sandbox / cwd。
 *
 * 五个入口都是薄壳：`chat` / `tui` 读 `settings.json` 并把 flag 交给
 * `resolveHarnessOptions()`；`web` 把 host options 交给同一个函数；`sdk` /
 * `headless` 直接把 `HarnessOptions` 交给 `createHarness`（内部同样走它）。
 * 这里不起五个进程，只比解析结果。
 *
 * 审批不在比较范围：它是入口差异（CLI 问终端、Web 走 approval broker、SDK 与
 * headless 不传），缺省都由 base 按拒绝处理。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { assembleHarnessOptions, resolveHarnessOptions } from '@new-harness/base'
import type { HarnessOptions } from '@new-harness/base'
import { BASE_ROWS, resolveRows } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'
import { parseChat } from '../src/args/chat.ts'
import { harnessOptionsFromProfile } from '../src/harness-options.ts'
import { harnessOptions as tuiHarnessOptions, parseArgs as parseTuiArgs } from '../../tui/src/main.ts'
import { webHarnessOptions } from '../../web/src/server.ts'

/** 测试用的 harness home。 */
const HOME = '/tmp/harness-home'

/** 测试用的工作目录。 */
const CWD = '/tmp/harness-cwd'

/**
 * 造一个改过 route / retries / sandbox 的 profile。
 * @returns 解析后的 profile。
 */
function demoProfile(): ResolvedProfile {
  return {
    name: 'demo',
    entry: 'chat',
    dir: '/tmp/harness-home/profiles/demo',
    bundles: [],
    compose: [],
    rowOverrides: [],
    rows: resolveRows(BASE_ROWS, [
      { id: 'route', config: { provider: 'anthropic', model: 'claude-x', temperature: 0.3, maxTokens: 1024 } },
      { id: 'retries', config: { retries: 2 } },
      { id: 'sandbox', config: { kind: 'local' } },
    ]).rows,
    warnings: [],
  }
}

/**
 * 取优先级合成相关的字段；approve 等入口差异不参与比较。
 * @param options - 入口解析出的选项。
 * @returns 可深比较的优先级快照。
 */
function priorityOf(options: HarnessOptions): Record<string, unknown> {
  return {
    route: options.route,
    generation: options.generation,
    preset: options.preset,
    retries: options.retries,
    sandbox: options.sandbox,
    cwd: options.cwd,
    home: options.home,
  }
}

test('1) 无 settings、无显式输入：五个入口的优先级结果一致', () => {
  const profile = demoProfile()
  const chat = harnessOptionsFromProfile(parseChat(['--cwd', CWD]), HOME, {}, profile)
  const tui = tuiHarnessOptions(parseTuiArgs(['--cwd', CWD]), HOME, {}, profile)
  const web = webHarnessOptions(profile, { cwd: CWD }, {}, { cwd: CWD, home: HOME })
  const sdk = assembleHarnessOptions({ profile, cwd: CWD, home: HOME })
  const headless = assembleHarnessOptions({ profile, cwd: CWD, home: HOME })

  assert.deepEqual(priorityOf(tui), priorityOf(chat))
  assert.deepEqual(priorityOf(web), priorityOf(chat))
  assert.deepEqual(priorityOf(sdk), priorityOf(chat))
  assert.deepEqual(priorityOf(headless), priorityOf(chat))
  assert.deepEqual(chat.route, { provider: 'anthropic', model: 'claude-x' })
  assert.equal(chat.retries, 2)
  assert.equal(chat.sandbox, true)
})

test('2) settings.json 只对 CLI 系入口生效：chat/tui 移动，web/sdk/headless 不动', () => {
  const profile = demoProfile()
  const settings = { provider: 'openai', model: 'gpt-y', preset: 'review', cwd: '/settings/cwd' }
  const chat = harnessOptionsFromProfile(parseChat([]), HOME, settings, profile)
  const tui = tuiHarnessOptions(parseTuiArgs([]), HOME, settings, profile)
  const web = webHarnessOptions(profile, {}, {}, { cwd: CWD, home: HOME })
  const sdk = assembleHarnessOptions({ profile, cwd: CWD, home: HOME })
  const headless = assembleHarnessOptions({ profile, cwd: CWD, home: HOME })

  assert.deepEqual(priorityOf(tui), priorityOf(chat))
  assert.deepEqual(chat.route, { provider: 'openai', model: 'gpt-y' })
  assert.equal(chat.preset, 'review')
  assert.equal(chat.cwd, '/settings/cwd')

  assert.deepEqual(priorityOf(web), priorityOf(sdk))
  assert.deepEqual(priorityOf(headless), priorityOf(sdk))
  assert.deepEqual(web.route, { provider: 'anthropic', model: 'claude-x' })
  assert.equal(web.preset, undefined)
  assert.equal(web.cwd, CWD)
})

test('3) 同一显式输入（route / generation / retries / sandbox）四个入口结果一致', () => {
  const profile = demoProfile()
  const chat = harnessOptionsFromProfile(
    parseChat([
      '--provider', 'deepseek',
      '--model', 'deepseek-chat',
      '--reasoning-effort', 'high',
      '--max-tokens', '2048',
      '--temperature', '0.2',
      '--retries', '5',
      '--sandbox', 'windows-low',
      '--cwd', CWD,
    ]),
    HOME,
    {},
    profile,
  )
  // Web 的显式层是 host options（`--model` 等最终也折成同一组字段）。
  const source: HarnessOptions = {
    route: { provider: 'deepseek', model: 'deepseek-chat' },
    generation: { reasoningEffort: 'high', maxTokens: 2048, temperature: 0.2 },
    retries: 5,
    sandbox: 'windows-low',
    cwd: CWD,
  }
  const web = webHarnessOptions(profile, source, {}, { cwd: CWD, home: HOME })
  const sdk = assembleHarnessOptions({ profile, ...source, home: HOME })
  const headless = assembleHarnessOptions({ profile, ...source, home: HOME })

  assert.deepEqual(priorityOf(web), priorityOf(chat))
  assert.deepEqual(priorityOf(sdk), priorityOf(chat))
  assert.deepEqual(priorityOf(headless), priorityOf(chat))
  assert.deepEqual(chat.route, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.deepEqual(chat.generation, { reasoningEffort: 'high', maxTokens: 2048, temperature: 0.2 })
  assert.equal(chat.retries, 5)
  assert.equal(chat.sandbox, 'windows-low')
})

test('4) 审批不进入选项合成：五个入口都不自带 approve，缺省由 base 拒绝', () => {
  const profile = demoProfile()
  const chat = harnessOptionsFromProfile(parseChat([]), HOME, {}, profile)
  const tui = tuiHarnessOptions(parseTuiArgs([]), HOME, {}, profile)
  const web = webHarnessOptions(profile, {}, {}, { cwd: CWD, home: HOME })
  const sdk = assembleHarnessOptions({ profile, cwd: CWD, home: HOME })
  for (const options of [chat, tui, web, sdk]) {
    assert.equal(options.approve, undefined)
    assert.equal(options.guard, undefined)
  }
})

test('5) 三个入口函数就是 resolveHarnessOptions 的薄壳（逐字比较结果）', () => {
  const profile = demoProfile()
  const settings = { provider: 'openai', model: 'gpt-y' }
  const flags = parseChat(['--preset', 'review', '--cwd', CWD])
  const chat = harnessOptionsFromProfile(flags, HOME, settings, profile)
  assert.deepEqual(
    chat,
    resolveHarnessOptions({ profile, settings, explicit: { ...flags, home: HOME } }),
  )

  const tuiArgs = parseTuiArgs(['--session', 's-1', '--resume'])
  const tui = tuiHarnessOptions(tuiArgs, HOME, settings, profile)
  assert.deepEqual(
    tui,
    resolveHarnessOptions({
      profile,
      settings,
      explicit: { sessionId: 's-1', resume: true, home: HOME },
    }),
  )

  const source: HarnessOptions = { cwd: CWD }
  const web = webHarnessOptions(profile, source, { sessionId: 's-2' }, { cwd: CWD, home: HOME })
  assert.deepEqual(
    web,
    resolveHarnessOptions({
      profile,
      explicit: { cwd: CWD, sessionId: 's-2', home: HOME },
    }),
  )
})

test('6) 入口文件不再各写一份 route 合并', async () => {
  const files = [
    fileURLToPath(new URL('../src/harness-options.ts', import.meta.url)),
    fileURLToPath(new URL('../../tui/src/main.ts', import.meta.url)),
    fileURLToPath(new URL('../../web/src/server.ts', import.meta.url)),
  ]
  for (const file of files) {
    const text = await readFile(file, 'utf8')
    assert.ok(
      text.includes('resolveHarnessOptions') || text.includes('assembleHarnessOptions'),
      `${file} 应调用共享的选项合成函数`,
    )
    assert.equal(text.includes('function resolveRoute('), false, `${file} 不应自己实现 resolveRoute`)
    assert.equal(text.includes('routeOptionFor'), false, `${file} 不应自己实现 routeOptionFor`)
  }
})
