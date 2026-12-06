/**
 * `launchProfile()` 的契约测试：按 `profile.entry` 分派到注入的 hosts。
 *
 * 不真的起 Web / SDK；这里只验证分派、透传的上下文，以及 `chat` / `acp` /
 * 未知 entry 的分支。另附 `providers` 子命令的 `--profile` 解析断言。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchProfile } from '../src/entry.ts'
import { parseArgs } from '../src/args.ts'
import type { EntryContext, EntryHosts, ProfileEntry } from '../src/entry.ts'
import type { ResolvedProfile } from '@new-harness/profile'

/**
 * 建一个临时 home 与命名 profile。
 * @param entry - 入口；undefined 表示对象上没有 entry（旧调用方）。
 * @returns home 与 profile。
 */
async function demoProfile(entry: ProfileEntry | undefined): Promise<{ home: string; profile: ResolvedProfile }> {
  const home = await mkdtemp(join(tmpdir(), 'harness-cli-entry-'))
  return {
    home,
    profile: {
      name: 'demo',
      entry: entry as ProfileEntry,
      dir: join(home, 'profiles', 'demo'),
      bundles: [],
      compose: [],
      rows: [],
      warnings: [],
    },
  }
}

/**
 * 造一个记录调用的 hosts。
 * @returns hosts 与调用记录。
 */
function recorder(): {
  hosts: EntryHosts
  calls: Array<{ entry: string; ctx: EntryContext }>
} {
  const calls: Array<{ entry: string; ctx: EntryContext }> = []
  const hosts: EntryHosts = {
    web: async (ctx) => {
      calls.push({ entry: 'web', ctx })
    },
    headless: async (ctx) => {
      calls.push({ entry: 'headless', ctx })
    },
    sdk: async (ctx) => {
      calls.push({ entry: 'sdk', ctx })
    },
  }
  return { hosts, calls }
}

test('1) chat 入口不调用任何 host，直接返回', async () => {
  const { home, profile } = await demoProfile('chat')
  const { hosts, calls } = recorder()
  await launchProfile(profile, ['--home', home, '--resume'], hosts)
  assert.deepEqual(calls, [])

  // 旧调用方没有 entry 字段时按 chat 处理。
  const legacy = { ...profile, entry: undefined as unknown as ProfileEntry }
  await launchProfile(legacy, ['--home', home], hosts)
  assert.deepEqual(calls, [])
})

test('2) web / headless / sdk 各调自己的 host，并透传上下文', async () => {
  for (const entry of ['web', 'headless', 'sdk'] as const) {
    const { home, profile } = await demoProfile(entry)
    const { hosts, calls } = recorder()
    const args = ['--home', home, '--port', '0', 'hello']
    await launchProfile(profile, args, hosts)
    assert.equal(calls.length, 1, entry)
    const call = calls[0]!
    assert.equal(call.entry, entry)
    assert.equal(call.ctx.profile, profile)
    assert.equal(call.ctx.profileName, 'demo')
    assert.equal(call.ctx.baseHome, home)
    assert.equal(call.ctx.dataHome, join(home, 'profiles', 'demo'))
    assert.deepEqual(call.ctx.args, args)
  }
})

test('3) acp 报“本构建不可用”', async () => {
  const { home, profile } = await demoProfile('acp')
  const { hosts, calls } = recorder()
  await assert.rejects(
    () => launchProfile(profile, ['--home', home], hosts),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal(error.message, 'profile entry "acp" is not available in this build')
      return true
    },
  )
  assert.deepEqual(calls, [])
})

test('4) 未知 entry 抛错并列出合法值', async () => {
  const { home, profile } = await demoProfile('chat')
  const { hosts, calls } = recorder()
  const bad = { ...profile, entry: 'terminal' as ProfileEntry }
  await assert.rejects(
    () => launchProfile(bad, ['--home', home], hosts),
    /unknown profile entry "terminal"; expected chat, web, headless, sdk, acp/,
  )
  assert.deepEqual(calls, [])
})

test('5) dataHome 对 default profile 回到 base home', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-cli-entry-'))
  const profile: ResolvedProfile = {
    name: 'default',
    entry: 'headless',
    dir: join(home, 'profiles', 'default'),
    bundles: [],
    compose: [],
    rows: [],
    warnings: [],
  }
  const { hosts, calls } = recorder()
  await launchProfile(profile, ['--home', home, 'hi'], hosts)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.ctx.profileName, 'default')
  assert.equal(calls[0]?.ctx.dataHome, home)
})

test('6) providers 接受 --profile、--json 与 --refresh，缺值报错', () => {
  const parsed = parseArgs(['providers', '--profile', 'demo', '--home', 'x', '--json', '--refresh'])
  if ('help' in parsed || parsed.command !== 'providers') throw new Error('expected providers args')
  assert.equal(parsed.profile, 'demo')
  assert.equal(parsed.home, 'x')
  assert.equal(parsed.json, true)
  assert.equal(parsed.refresh, true)

  const bare = parseArgs(['providers'])
  if ('help' in bare || bare.command !== 'providers') throw new Error('expected providers args')
  assert.equal(bare.profile, undefined)
  assert.equal(bare.json, false)
  assert.equal(bare.refresh, false)

  assert.throws(
    () => parseArgs(['providers', '--profile']),
    /option "--profile" needs a value/,
  )
  assert.throws(
    () => parseArgs(['providers', '--json', '--bogus']),
    /unknown option "--bogus" for providers/,
  )
  // 旧的探测开关已删除：拼错或沿用旧名都直接报错。
  assert.throws(
    () => parseArgs(['providers', '--discover']),
    /unknown option "--discover" for providers/,
  )
})

test('7) --retries 不再是 CLI 选项：chat/run 都按未知选项报错，帮助文本不再列出', () => {
  assert.throws(() => parseArgs(['chat', '--retries', '2']), /unknown option "--retries"/)
  assert.throws(() => parseArgs(['run', 'hi', '--retries', '2']), /unknown option "--retries" for run/)
  // 纯 flag 走 chat 解析，同样拒绝。
  assert.throws(() => parseArgs(['--retries', '2']), /unknown option "--retries"/)
  const help = parseArgs(['--help'])
  if (!('help' in help)) throw new Error('expected help text')
  assert.equal(help.text.includes('--retries'), false)
})
