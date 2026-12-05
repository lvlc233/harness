/**
 * CLI 参数解析的契约测试：
 *
 * - 首参是子命令、同时又有同名 profile 时提示改用 `--profile`；
 * - `attachments gc` 接受 `--home`/`--profile`，未知动作与未知选项直接报错。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KNOWN_COMMANDS, parseArgs, shadowedProfileWarning } from '../src/args.ts'

test('1) 子命令遮蔽同名 profile 时提示 --profile 入口，其余情况不提示', () => {
  const warning = shadowedProfileWarning('chat', true)
  assert.match(warning ?? '', /"chat" subcommand/)
  assert.match(warning ?? '', /--profile chat/)

  // 没有同名 profile：子命令正常解析，不额外提示。
  assert.equal(shadowedProfileWarning('chat', false), undefined)
  // 首参不是子命令：由 profile 路由处理，不属于“被遮蔽”。
  assert.equal(shadowedProfileWarning('coder', true), undefined)
  // 没有首参（纯 flag）：不涉及。
  assert.equal(shadowedProfileWarning(undefined, true), undefined)

  // 每个内建命令都有同名 profile 的提示，且都指向同一个出口。
  for (const command of KNOWN_COMMANDS) {
    assert.match(shadowedProfileWarning(command, true) ?? '', new RegExp(`--profile ${command}`))
  }
})

test('2) attachments gc 解析 home 与 profile；缺动作、未知动作与未知选项报错', () => {  assert.deepEqual(parseArgs(['attachments', 'gc']), {
    command: 'attachments',
    action: 'gc',
  })
  assert.deepEqual(parseArgs(['attachments', 'gc', '--home', '/tmp/home', '--profile', 'work']), {
    command: 'attachments',
    action: 'gc',
    home: '/tmp/home',
    profile: 'work',
  })
  // 选项顺序无关。
  assert.deepEqual(parseArgs(['attachments', '--profile', 'work', 'gc']), {
    command: 'attachments',
    action: 'gc',
    profile: 'work',
  })

  assert.throws(() => parseArgs(['attachments']), /attachments needs an action/)
  assert.throws(() => parseArgs(['attachments', 'prune']), /unknown attachments action/)
  assert.throws(() => parseArgs(['attachments', 'gc', '--json']), /unknown option "--json" for attachments/)
  assert.throws(() => parseArgs(['attachments', 'gc', '--home']), /needs a value/)
  assert.throws(() => parseArgs(['attachments', 'gc', 'extra']), /unexpected argument/)
})

test('3) browser open/shot 解析 URL、--json 与 --out', () => {
  assert.deepEqual(parseArgs(['browser', 'open', 'https://example.com/']), {
    command: 'browser',
    action: 'open',
    url: 'https://example.com/',
    json: false,
  })
  assert.deepEqual(parseArgs(['browser', 'open', 'https://example.com/', '--json']), {
    command: 'browser',
    action: 'open',
    url: 'https://example.com/',
    json: true,
  })
  assert.deepEqual(parseArgs(['browser', 'shot', 'http://127.0.0.1:8080/', '--out', 'shot.png', '--json']), {
    command: 'browser',
    action: 'shot',
    url: 'http://127.0.0.1:8080/',
    json: true,
    out: 'shot.png',
  })

  assert.throws(() => parseArgs(['browser']), /browser needs an action: open or shot/)
  assert.throws(() => parseArgs(['browser', 'click', 'https://example.com/']), /unknown browser action "click"/)
  assert.throws(() => parseArgs(['browser', 'open']), /browser open needs a URL/)
  assert.throws(() => parseArgs(['browser', 'shot', 'https://example.com/', '--out']), /needs a value/)
  assert.throws(() => parseArgs(['browser', 'open', 'https://example.com/', '--out', 'x.png']), /only applies to browser shot/)
  assert.throws(() => parseArgs(['browser', 'open', 'https://example.com/', '--timeout', '5']), /unknown option "--timeout"/)
  assert.throws(() => parseArgs(['browser', 'open', 'https://example.com/', 'extra']), /unexpected argument "extra"/)

  const help = parseArgs(['--help'])
  assert.match('text' in help ? help.text : '', /browser shot <url>/)
  assert.match('text' in help ? help.text : '', /BROWSER_PATH/)
  assert.ok(KNOWN_COMMANDS.has('browser'))
})

test('4) fork --seq 解析为 atSeq 切点；--at 与 --seq 互斥', () => {
  assert.deepEqual(parseArgs(['fork', 'session-1']), {
    command: 'fork',
    sessionId: 'session-1',
  })
  assert.deepEqual(parseArgs(['fork', 'session-1', '--seq', '12']), {
    command: 'fork',
    sessionId: 'session-1',
    seq: 12,
  })
  assert.deepEqual(parseArgs(['fork', '--seq', '0', 'session-1', '--home', '/tmp/h']), {
    command: 'fork',
    sessionId: 'session-1',
    seq: 0,
    home: '/tmp/h',
  })
  assert.deepEqual(parseArgs(['fork', 'session-1', '--at', '9']), {
    command: 'fork',
    sessionId: 'session-1',
    at: 9,
  })
  assert.throws(() => parseArgs(['fork']), /fork needs a session id/)
  assert.throws(() => parseArgs(['fork', 'session-1', '--seq', '-1']), /--seq must be a non-negative integer/)
  assert.throws(() => parseArgs(['fork', 'session-1', '--at', '3', '--seq', '4']), /either --at or --seq/)
})

test('5) plugins 命令解析：动作、目标与 --json', () => {
  assert.deepEqual(parseArgs(['plugins']), { command: 'plugins', action: 'list', json: false })
  assert.deepEqual(parseArgs(['plugins', 'list', '--json']), { command: 'plugins', action: 'list', json: true })
  assert.deepEqual(parseArgs(['plugins', 'install', 'C:/tmp/alpha']), {
    command: 'plugins',
    action: 'install',
    target: 'C:/tmp/alpha',
    json: false,
  })
  assert.deepEqual(parseArgs(['plugins', 'remove', 'alpha', '--home', '/tmp/home']), {
    command: 'plugins',
    action: 'remove',
    target: 'alpha',
    json: false,
    home: '/tmp/home',
  })
  assert.throws(() => parseArgs(['plugins', 'install']), /plugins install needs a target/)
  assert.throws(() => parseArgs(['plugins', 'list', '--nope']), /unknown option "--nope" for plugins/)
})

test('6) sessions search 解析：查询、--json、--limit 与缺查询', () => {
  assert.deepEqual(parseArgs(['sessions']), { command: 'sessions', action: 'list', json: false, regex: false })
  assert.deepEqual(parseArgs(['sessions', 'search', 'needle']), {
    command: 'sessions',
    action: 'search',
    query: 'needle',
    json: false,
    regex: false,
  })
  assert.deepEqual(parseArgs(['sessions', 'search', 'needle', '--json', '--limit', '5', '--regex']), {
    command: 'sessions',
    action: 'search',
    query: 'needle',
    json: true,
    limit: 5,
    regex: true,
  })
  assert.throws(() => parseArgs(['sessions', 'search']), /sessions search needs a query/)
  assert.throws(() => parseArgs(['sessions', 'search', 'x', '--limit', '0']), /--limit must be a positive integer/)
})

test('7) modes 子命令与 chat/run 的 --mode', () => {
  // list 是缺省动作；--json 与目录选项照常解析。
  assert.deepEqual(parseArgs(['modes']), { command: 'modes', action: 'list', json: false })
  assert.deepEqual(parseArgs(['modes', 'list', '--json', '--home', '/tmp/home']), {
    command: 'modes',
    action: 'list',
    json: true,
    home: '/tmp/home',
  })

  assert.deepEqual(parseArgs(['modes', 'show', 'react']), { command: 'modes', action: 'show', id: 'react', json: false })
  assert.deepEqual(parseArgs(['modes', 'validate', 'react', '--file', '-']), {
    command: 'modes',
    action: 'validate',
    id: 'react',
    file: '-',
    json: false,
  })
  assert.deepEqual(parseArgs(['modes', 'use', 'chat', '--profile', 'work']), {
    command: 'modes',
    action: 'use',
    id: 'chat',
    json: false,
    profile: 'work',
  })

  // 没有 id、选项放错动作、未知选项都要报错。
  assert.throws(() => parseArgs(['modes', 'show']), /modes show needs a mode id/)
  assert.throws(() => parseArgs(['modes', 'use', 'chat', '--file', 'x.md']), /only applies to modes validate/)
  assert.throws(() => parseArgs(['modes', 'list', '--bogus']), /unknown option "--bogus" for modes/)

  // chat / run 的 --mode 进入选项；空值直接拒绝。
  const chatArgs = parseArgs(['chat', '--mode', 'plan-execute']) as Extract<ReturnType<typeof parseArgs>, { command: 'chat' }>
  assert.equal(chatArgs.mode, 'plan-execute')
  const runArgs = parseArgs(['run', '--mode', 'chat', 'prompt']) as Extract<ReturnType<typeof parseArgs>, { command: 'run' }>
  assert.equal(runArgs.mode, 'chat')
  assert.throws(() => parseArgs(['chat', '--mode']), /needs a value/)
  assert.throws(() => parseArgs(['run', '--mode', ' ', 'prompt']), /--mode must be a non-empty string/)
})
