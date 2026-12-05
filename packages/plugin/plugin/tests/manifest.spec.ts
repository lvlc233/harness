/**
 * 插件清单与版本范围的纯函数契约：解析、拒绝坏形状、常用 semver 子集。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  compareSemver,
  isValidRange,
  parseSemver,
  validateManifest,
} from '../src/manifest.ts'

test('1) 版本解析与比较', () => {
  assert.deepEqual(parseSemver('1.2.3'), [1, 2, 3])
  assert.deepEqual(parseSemver('0.0.1-beta.2'), [0, 0, 1])
  assert.deepEqual(parseSemver('1.2'), undefined)
  assert.deepEqual(parseSemver('v1.2.3'), undefined)
  assert.ok(compareSemver([1, 2, 3], [1, 2, 3]) === 0)
  assert.ok(compareSemver([1, 2, 4], [1, 2, 3]) > 0)
})

test('2) 版本范围：^ / ~ / 比较符 / 精确 / 非法', () => {
  assert.equal(isValidRange('*'), true)
  assert.equal(isValidRange('^1.2.3'), true)
  assert.equal(isValidRange('~1.2.3'), true)
  assert.equal(isValidRange('>=1.2.3 <2.0.0'), true)
  assert.equal(isValidRange('1.2.3'), true)
  assert.equal(isValidRange('^1.2'), false)
  assert.equal(isValidRange('1.2.3 || 2.0.0'), false)
  assert.equal(isValidRange(''), false)
})

test('3) 清单校验：合法、目录名一致、坏入口与坏权限', () => {
  const manifest = validateManifest({
    name: 'alpha',
    version: '1.2.3',
    entry: 'index.mjs',
    dependencies: { beta: '^2.0.0' },
    permissions: { tools: ['alpha_tool'] },
  }, 'alpha')
  assert.equal(manifest.name, 'alpha')
  assert.deepEqual(manifest.permissions.tools, ['alpha_tool'])
  assert.deepEqual(manifest.dependencies, { beta: '^2.0.0' })

  assert.throws(
    () => validateManifest({ name: 'other', version: '1.0.0', entry: 'index.mjs', permissions: { tools: [] } }, 'alpha'),
    /package directory is "alpha"/,
  )
  assert.throws(
    () => validateManifest({ name: 'alpha', version: '1.0.0', entry: '../x.mjs', permissions: { tools: [] } }, 'alpha'),
    /stay inside the package/,
  )
  assert.throws(
    () => validateManifest({ name: 'alpha', version: '1.0.0', entry: 'index.txt', permissions: { tools: [] } }, 'alpha'),
    /end with \.mjs or \.js/,
  )
  assert.throws(
    () => validateManifest({ name: 'alpha', version: '1.0.0', entry: 'index.mjs' }, 'alpha'),
    /permissions/,
  )
  assert.throws(
    () => validateManifest({
      name: 'alpha',
      version: '1.0.0',
      entry: 'index.mjs',
      dependencies: { beta: 'not-a-range' },
      permissions: { tools: [] },
    }, 'alpha'),
    /invalid version range/,
  )
  assert.throws(
    () => validateManifest({ name: 'alpha', version: '1.0.0', entry: 'index.mjs', permissions: { tools: ['x', 'x'] } }, 'alpha'),
    /must not contain duplicates/,
  )
})

test('4) 未知顶层字段拒绝；services 合法但坏形状仍拒绝', () => {
  assert.throws(
    () => validateManifest({
      name: 'alpha',
      version: '1.0.0',
      entry: 'index.mjs',
      permissions: { tools: [] },
      unexpectedKey: true,
    }, 'alpha'),
    /unknown field "unexpectedKey"/,
  )
  const withServices = validateManifest({
    name: 'alpha',
    version: '1.0.0',
    entry: 'index.mjs',
    permissions: { tools: [], services: ['alpha_service'] },
  }, 'alpha')
  assert.deepEqual(withServices.permissions.services, ['alpha_service'])
  assert.throws(
    () => validateManifest({
      name: 'alpha',
      version: '1.0.0',
      entry: 'index.mjs',
      permissions: { tools: [], services: ['x', 'x'] },
    }, 'alpha'),
    /permissions\.services.*duplicates/,
  )
  assert.throws(
    () => validateManifest({
      name: 'alpha',
      version: '1.0.0',
      entry: 'index.mjs',
      permissions: { tools: [], service: ['x'] },
    }, 'alpha'),
    /unknown field "permissions\.service"/,
  )
})
