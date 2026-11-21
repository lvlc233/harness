/**
 * brand 包的契约测试：值不变、不同品牌不可互换（编译期）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandNumber, brandString } from '../src/index.ts'
import type { Branded, BrandedNumber } from '../src/index.ts'

type AccountId = Branded<'AccountId'>
type OrderId = Branded<'OrderId'>
type Tick = BrandedNumber<'Tick'>

test('brandString 返回同一个字符串，只改类型', () => {
  const raw = 'acc-1'
  const id: AccountId = brandString<AccountId>(raw)
  assert.equal(id, raw)
  assert.equal(typeof id, 'string')
})

test('brandNumber 返回同一个数字，只改类型', () => {
  const tick: Tick = brandNumber<Tick>(42)
  assert.equal(tick, 42)
  assert.equal(typeof tick, 'number')
})

test('已带品牌的值可以再次传入并保持品牌', () => {
  const id: AccountId = brandString<AccountId>('acc-2')
  const again: AccountId = brandString(id)
  assert.equal(again, id)
})

test('不同品牌在类型层面不可互换', () => {
  const account: AccountId = brandString<AccountId>('acc-3')
  const order: OrderId = brandString<OrderId>('acc-3')
  // @ts-expect-error 不同品牌不能互相赋值
  const wrong: OrderId = account
  // @ts-expect-error 裸字符串不能直接当品牌值
  const bare: AccountId = 'acc-4'
  assert.equal(String(wrong), String(order))
  assert.equal(String(bare), 'acc-4')
})
