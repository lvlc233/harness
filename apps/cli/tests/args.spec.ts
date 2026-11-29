/**
 * 首参是子命令、同时又有同名 profile 时提示契约。
 *
 * `dsh chat` 永远按子命令解析；`<home>/profiles/chat/` 存在时不能让用户以为
 * 已经进了那个 profile，所以提示改用 `--profile`。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KNOWN_COMMANDS, shadowedProfileWarning } from '../src/args.ts'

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
