/**
 * 鉴权的契约测试：未配置、显式/env token、正确/错误头与 URL token。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTokenAuth, tokenFromUrl } from '../src/index.ts'

test('1) 没有 token 时返回 undefined', () => {
  const previous = process.env.HARNESS_WEB_TOKEN
  delete process.env.HARNESS_WEB_TOKEN
  try {
    assert.equal(createTokenAuth(), undefined)
    assert.equal(createTokenAuth({ token: '   ' }), undefined)
  } finally {
    if (previous !== undefined) process.env.HARNESS_WEB_TOKEN = previous
  }
})

test('2) 显式 token 与 env 回退', () => {
  const explicit = createTokenAuth({ token: 'secret' })
  assert.ok(explicit !== undefined)
  assert.equal(explicit.check('Bearer secret'), true)
  assert.equal(explicit.check('bearer secret'), true)
  assert.equal(explicit.check('Bearer wrong'), false)
  assert.equal(explicit.check('secret'), false)
  assert.equal(explicit.check(undefined), false)

  process.env.HARNESS_WEB_TOKEN = 'from-env'
  try {
    const fromEnv = createTokenAuth()
    assert.equal(fromEnv?.check('Bearer from-env'), true)
  } finally {
    delete process.env.HARNESS_WEB_TOKEN
  }
})

test('3) URL token 解析', () => {
  assert.equal(tokenFromUrl('/?token=abc'), 'abc')
  assert.equal(tokenFromUrl('/?x=1'), undefined)
  assert.equal(tokenFromUrl('/'), undefined)
  assert.equal(tokenFromUrl(undefined), undefined)
})
