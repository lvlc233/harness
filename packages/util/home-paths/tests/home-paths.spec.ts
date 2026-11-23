/**
 * home-paths 的契约测试：默认 home、环境变量覆盖、sessions 与单文件路径。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { harnessPaths, resolveHarnessHome, sessionFile } from '../src/index.ts'

test('1) 默认 home 是 cwd 下的 .harness', () => {
  const home = resolveHarnessHome({}, join('C:', 'work', 'project'))
  assert.equal(home, join('C:', 'work', 'project', '.harness'))
})

test('2) HARNESS_HOME 覆盖默认值，相对路径按 cwd 解析', () => {
  assert.equal(resolveHarnessHome({ HARNESS_HOME: 'state' }, join('C:', 'work')), resolve(join('C:', 'work'), 'state'))
  assert.equal(resolveHarnessHome({ HARNESS_HOME: '  ' }, join('C:', 'work')), join('C:', 'work', '.harness'))
})

test('3) sessions 与单文件路径', () => {
  const paths = harnessPaths(join('C:', 'h'))
  assert.equal(paths.sessions, join('C:', 'h', 'sessions'))
  assert.equal(sessionFile(join('C:', 'h'), 's1'), join('C:', 'h', 'sessions', 's1.jsonl'))
})
