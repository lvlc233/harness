/**
 * scope 包的契约测试：作用域的创建、归属查询、近 → 远的域链、分层注册的
 * 覆盖与回收，以及按域派发的事件过滤。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { ScopedLayers, chainOf, createScope, scopeOf, scopeTarget } from '../src/index.ts'

declare module 'cordis' {
  interface Events {
    'scope/ping'(value: string): void
  }
}

test('1) createScope 建独立 fiber，Scope 冻结且只带 key 与 ctx', async () => {
  const ctx = new Context()
  const scope = createScope(ctx, 'root')
  assert.equal(scope.key, 'root')
  assert.notEqual(scope.ctx, ctx)
  assert.equal(scope.ctx.fiber.name, 'scope:root')
  assert.equal(scopeOf(scope.ctx), scope)
  assert.ok(Object.isFrozen(scope))
  assert.deepEqual(Object.keys(scope).sort(), ['ctx', 'key'])
  await scope.ctx.fiber.dispose()
})

test('2) 根 context 不在任何域里，单个域的链只有自身', () => {
  const ctx = new Context()
  assert.equal(scopeOf(ctx), undefined)
  const scope = createScope(ctx, 'solo')
  assert.deepEqual(chainOf(scope), [scope])
})

test('3) 三层嵌套的 chainOf 从近到远，scopeOf 命中最近一层', () => {
  const ctx = new Context()
  const outer = createScope(ctx, 'outer')
  const middle = createScope(outer.ctx, 'middle')
  const inner = createScope(middle.ctx, 'inner')
  assert.deepEqual(chainOf(inner), [inner, middle, outer])
  assert.deepEqual(chainOf(middle), [middle, outer])
  assert.equal(scopeOf(inner.ctx), inner)
  assert.equal(scopeOf(middle.ctx), middle)
  assert.equal(scopeOf(outer.ctx), outer)
})

test('4) 派生 ctx 与所属 fiber 共享作用域，派生出的域接在同一条链上', () => {
  const ctx = new Context()
  const outer = createScope(ctx, 'outer')
  const derived = outer.ctx.extend()
  assert.equal(scopeOf(derived), outer)
  assert.equal(scopeOf(outer.ctx.isolate('probe')), outer)
  const inner = createScope(derived, 'inner')
  assert.deepEqual(chainOf(inner), [inner, outer])
  assert.equal(scopeOf(inner.ctx), inner)
})

test('5) 父域销毁级联清掉子域，归属回落到最近的存活祖先', async () => {
  const ctx = new Context()
  const outer = createScope(ctx, 'outer')
  const middle = createScope(outer.ctx, 'middle')
  const inner = createScope(middle.ctx, 'inner')
  const sibling = createScope(ctx, 'sibling')
  await middle.ctx.fiber.dispose()
  // 子域已销毁，但它所属的 fiber 仍挂在 outer 下，最近的存活域是 outer。
  assert.equal(scopeOf(middle.ctx), outer)
  assert.equal(scopeOf(inner.ctx), outer)
  assert.equal(scopeOf(outer.ctx), outer)
  assert.equal(scopeOf(sibling.ctx), sibling)

  await outer.ctx.fiber.dispose()
  assert.equal(scopeOf(outer.ctx), undefined)
  assert.equal(scopeOf(middle.ctx), undefined)
  assert.equal(scopeOf(inner.ctx), undefined)
  assert.equal(scopeOf(sibling.ctx), sibling)
})

test('6) 销毁后的域不再被命中，在它上面注册直接抛 inactive context', async () => {
  const scope = createScope(new Context(), 'once')
  await scope.ctx.fiber.dispose()
  assert.equal(scopeOf(scope.ctx), undefined)
  assert.throws(() => createScope(scope.ctx, 'retry'), /inactive context/)
  assert.throws(() => scope.ctx.effect(() => () => {}), /inactive context/)
})

test('7) ScopedLayers 全局层与单域覆盖，own 只给精确层', () => {
  const ctx = new Context()
  const outer = createScope(ctx, 'outer')
  const layers = new ScopedLayers<string>()
  layers.insert(undefined, ctx, 'greeting', 'global')
  layers.insert(outer, ctx, 'greeting', 'scoped')
  layers.insert(outer, ctx, 'only-outer', 'yes')
  assert.equal(layers.get(undefined, 'greeting'), 'global')
  assert.equal(layers.get(outer, 'greeting'), 'scoped')
  assert.deepEqual(layers.entries(undefined), [['greeting', 'global']])
  assert.deepEqual(layers.entries(outer), [['greeting', 'scoped'], ['only-outer', 'yes']])
  assert.deepEqual([...(layers.own(outer) ?? new Map())], [['greeting', 'scoped'], ['only-outer', 'yes']])

  const bare = createScope(ctx, 'bare')
  assert.equal(layers.own(bare), undefined)
  assert.equal(layers.get(bare, 'greeting'), 'global')
})

test('8) 三层近覆盖远：get 取最近命中，entries 按远 → 近覆盖', () => {
  const ctx = new Context()
  const outer = createScope(ctx, 'outer')
  const middle = createScope(outer.ctx, 'middle')
  const inner = createScope(middle.ctx, 'inner')
  const layers = new ScopedLayers<string>()
  layers.insert(undefined, ctx, 'shared', 'global')
  layers.insert(undefined, ctx, 'global-only', 'G')
  layers.insert(outer, ctx, 'shared', 'outer')
  layers.insert(outer, ctx, 'outer-only', 'O')
  layers.insert(middle, ctx, 'shared', 'middle')
  layers.insert(middle, ctx, 'middle-only', 'M')
  layers.insert(inner, ctx, 'shared', 'inner')
  layers.insert(inner, ctx, 'inner-only', 'I')

  assert.equal(layers.get(inner, 'shared'), 'inner')
  assert.equal(layers.get(middle, 'shared'), 'middle')
  assert.equal(layers.get(outer, 'shared'), 'outer')
  assert.equal(layers.get(inner, 'middle-only'), 'M')
  assert.equal(layers.get(inner, 'global-only'), 'G')
  assert.equal(layers.get(inner, 'missing'), undefined)

  assert.deepEqual(layers.entries(inner), [
    ['shared', 'inner'],
    ['global-only', 'G'],
    ['outer-only', 'O'],
    ['middle-only', 'M'],
    ['inner-only', 'I'],
  ])
  assert.deepEqual([...(layers.own(inner) ?? new Map())], [['shared', 'inner'], ['inner-only', 'I']])
})

test('9) 同一层重名抛错，跨层同名允许', () => {
  const ctx = new Context()
  const outer = createScope(ctx, 'outer')
  const layers = new ScopedLayers<string>()
  layers.insert(undefined, ctx, 'dup', 'global')
  assert.throws(() => layers.insert(undefined, ctx, 'dup', 'again'), /already registered in the global layer/)
  layers.insert(outer, ctx, 'dup', 'scoped')
  assert.throws(() => layers.insert(outer, ctx, 'dup', 'again'), /already registered in scope "outer"/)
  assert.equal(layers.get(outer, 'dup'), 'scoped')
  assert.equal(layers.get(undefined, 'dup'), 'global')
})

test('10) owner 销毁只撤销自己那一笔，层空了就删掉整个域层', async () => {
  const ctx = new Context()
  const first = createScope(ctx, 'first')
  const second = createScope(ctx, 'second')
  const layers = new ScopedLayers<string>()
  layers.insert(undefined, first.ctx, 'from-first', 'F')
  layers.insert(undefined, second.ctx, 'from-second', 'S')
  await first.ctx.fiber.dispose()
  assert.equal(layers.get(undefined, 'from-first'), undefined)
  assert.equal(layers.get(undefined, 'from-second'), 'S')

  const remove = layers.insert(second, second.ctx, 'only', 'V')
  assert.deepEqual([...(layers.own(second) ?? new Map())], [['only', 'V']])
  remove()
  assert.equal(layers.get(second, 'only'), undefined)
  assert.equal(layers.own(second), undefined)
  assert.equal(layers.get(undefined, 'from-second'), 'S')
})

test('11) 域销毁后整层消失，同 key 的新域不继承旧层', async () => {
  const ctx = new Context()
  const scope = createScope(ctx, 'shared-key')
  const layers = new ScopedLayers<string>()
  layers.insert(scope, ctx, 'token', 'old')
  assert.equal(layers.get(scope, 'token'), 'old')

  await scope.ctx.fiber.dispose()
  assert.equal(layers.own(scope), undefined)
  assert.equal(layers.get(scope, 'token'), undefined)
  assert.throws(() => layers.insert(scope, ctx, 'token', 'late'), /inactive context/)

  const replacement = createScope(ctx, 'shared-key')
  assert.equal(scopeOf(replacement.ctx), replacement)
  assert.equal(layers.own(replacement), undefined)
  assert.equal(layers.get(replacement, 'token'), undefined)
})

test('12) scopeTarget 只放行无域监听者与派发域的祖先、自身', () => {
  const ctx = new Context()
  const outer = createScope(ctx, 'outer')
  const sibling = createScope(ctx, 'sibling')
  const inner = createScope(outer.ctx, 'inner')
  const seen: string[] = []
  ctx.on('scope/ping', (value) => seen.push(`root:${value}`))
  outer.ctx.on('scope/ping', (value) => seen.push(`outer:${value}`))
  sibling.ctx.on('scope/ping', (value) => seen.push(`sibling:${value}`))
  inner.ctx.on('scope/ping', (value) => seen.push(`inner:${value}`))

  ctx.emit(scopeTarget(outer), 'scope/ping', 'to-outer')
  assert.deepEqual(seen, ['root:to-outer', 'outer:to-outer'])

  seen.length = 0
  ctx.emit(scopeTarget(inner), 'scope/ping', 'to-inner')
  assert.deepEqual(seen, ['root:to-inner', 'outer:to-inner', 'inner:to-inner'])

  seen.length = 0
  ctx.emit(scopeTarget(sibling), 'scope/ping', 'to-sibling')
  assert.deepEqual(seen, ['root:to-sibling', 'sibling:to-sibling'])
})
