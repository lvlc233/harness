/**
 * scope 包的契约测试：作用域创建、嵌套、活动记账、幂等销毁、父域级联与归属查询。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import ScopeRegistry, { ScopedLayers, createScope, scopeOf } from '../src/index.ts'

declare module 'cordis' {
  interface Events {
    'scope/ping'(value: string): void
  }
}

test('1) createScope 建独立 fiber 并暴露 key/ctx/parent', async () => {
  const ctx = new Context()
  const scope = createScope(ctx, 'root')
  assert.equal(scope.key, 'root')
  assert.equal(scope.parent, undefined)
  assert.notEqual(scope.ctx, ctx)
  assert.equal(scope.ctx.fiber.name, 'scope:root')
  assert.equal(scope.disposed, false)
  assert.equal(scope.active, false)
  assert.equal(scopeOf(scope.ctx), scope)
  await scope.dispose()
})

test('2) child() 在自身 ctx 下建子域，父子链接可查', async () => {
  const ctx = new Context()
  const parent = createScope(ctx, 'parent')
  const child = parent.child('child')
  assert.equal(child.parent, parent)
  assert.equal(child.ctx.fiber.parent, parent.ctx)
  assert.equal(scopeOf(child.ctx), child)
  await parent.dispose()
})

test('3) track() 记账活动注册，disposer 幂等', async () => {
  const scope = createScope(new Context(), 'tracked')
  assert.equal(scope.active, false)
  const first = scope.track()
  const second = scope.track()
  assert.equal(scope.active, true)
  first()
  assert.equal(scope.active, true)
  first()
  assert.equal(scope.active, true)
  second()
  assert.equal(scope.active, false)
  await scope.dispose()
})

test('4) 销毁后 track() 抛错', async () => {
  const scope = createScope(new Context(), 'dead')
  await scope.dispose()
  assert.throws(() => scope.track(), /has been disposed/)
})

test('5) dispose() 幂等且返回同一个 promise', async () => {
  const scope = createScope(new Context(), 'once')
  const first = scope.dispose()
  const second = scope.dispose()
  assert.equal(first, second)
  await first
  assert.equal(scope.disposed, true)
  assert.equal(scope.active, false)
  assert.equal(scopeOf(scope.ctx), undefined)
  await scope.dispose()
  assert.equal(scopeOf(scope.ctx), undefined)
})

test('6) 已销毁的 context 上不能再建作用域', async () => {
  const scope = createScope(new Context(), 'closed')
  await scope.dispose()
  assert.throws(() => createScope(scope.ctx, 'next'), /inactive context/)
})

test('7) 父域 dispose 级联销毁全部嵌套子域', async () => {
  const ctx = new Context()
  const parent = createScope(ctx, 'parent')
  const child = parent.child('child')
  const grandchild = child.child('grandchild')
  const release = child.track()
  assert.equal(child.active, true)
  await parent.dispose()
  assert.equal(parent.disposed, true)
  assert.equal(child.disposed, true)
  assert.equal(child.active, false)
  assert.equal(grandchild.disposed, true)
  assert.equal(scopeOf(child.ctx), undefined)
  assert.equal(scopeOf(grandchild.ctx), undefined)
  release()
  await child.dispose()
  await grandchild.dispose()
})

test('8) 子域里的 effect 随父域销毁而清理', async () => {
  const ctx = new Context()
  const parent = createScope(ctx, 'parent')
  const child = parent.child('child')
  let live = 0
  child.ctx.effect(() => {
    live += 1
    return () => {
      live -= 1
    }
  })
  assert.equal(live, 1)
  await parent.dispose()
  assert.equal(live, 0)
  assert.throws(() => child.ctx.effect(() => () => {}), /inactive context/)
})

test('9) 子域里的监听在父域销毁后不再生效', async () => {
  const ctx = new Context()
  const parent = createScope(ctx, 'parent')
  const child = parent.child('child')
  const seen: string[] = []
  child.ctx.on('scope/ping', (value) => seen.push(value))
  ctx.emit('scope/ping', 'before')
  assert.deepEqual(seen, ['before'])
  await parent.dispose()
  ctx.emit('scope/ping', 'after')
  assert.deepEqual(seen, ['before'])
})

test('10) 兄弟作用域互不影响', async () => {
  const ctx = new Context()
  const left = createScope(ctx, 'left')
  const right = createScope(ctx, 'right')
  const releaseLeft = left.track()
  const releaseRight = right.track()
  await left.dispose()
  assert.equal(left.disposed, true)
  assert.equal(right.disposed, false)
  assert.equal(right.active, true)
  releaseLeft()
  releaseRight()
  await right.dispose()
})

test('11) 派生的 context 仍归属同一作用域', async () => {
  const ctx = new Context()
  const scope = createScope(ctx, 'outer')
  const derived = scope.ctx.extend()
  assert.equal(scopeOf(derived), scope)
  const child = createScope(derived, 'inner')
  assert.equal(child.parent, scope)
  await scope.dispose()
  assert.equal(child.disposed, true)
})

test('12) 销毁后即使还有未释放的注册 active 也为 false', async () => {
  const scope = createScope(new Context(), 'leaky')
  scope.track()
  assert.equal(scope.active, true)
  await scope.dispose()
  assert.equal(scope.disposed, true)
  assert.equal(scope.active, false)
})

test('13) 注册表创建并登记作用域，get/has/list 可查', async () => {
  const ctx = new Context()
  await ctx.use(ScopeRegistry)
  const alpha = ctx.scopes.create('alpha')
  const beta = ctx.scopes.create('beta')

  assert.equal(ctx.scopes.get('alpha'), alpha)
  assert.equal(ctx.scopes.has('beta'), true)
  assert.deepEqual(ctx.scopes.list().map((scope) => scope.key), ['alpha', 'beta', 'root'])
  assert.deepEqual(ctx.scopes.childrenOf(ctx.scopes.root()).map((scope) => scope.key), ['alpha', 'beta'])
  assert.equal(beta.parent, ctx.scopes.root())
})

test('14) 重复 key 被拒绝，旧作用域不受影响', async () => {
  const ctx = new Context()
  await ctx.use(ScopeRegistry)
  const first = ctx.scopes.create('dup')

  assert.throws(() => ctx.scopes.create('dup'), /scope "dup" is already registered/)
  assert.equal(ctx.scopes.get('dup'), first)
})

test('15) 显式父域与子域创建', async () => {
  const ctx = new Context()
  await ctx.use(ScopeRegistry)
  const parent = ctx.scopes.create('parent')
  const child = ctx.scopes.create('child', parent)

  assert.equal(child.parent, parent)
  assert.deepEqual(ctx.scopes.childrenOf(parent).map((scope) => scope.key), ['child'])
})

test('16) 销毁后从注册表摘除；父域销毁级联清理子域', async () => {
  const ctx = new Context()
  await ctx.use(ScopeRegistry)
  const parent = ctx.scopes.create('parent')
  ctx.scopes.create('child', parent)
  const solo = ctx.scopes.create('solo')

  await solo.dispose()
  assert.equal(ctx.scopes.has('solo'), false)
  assert.deepEqual(ctx.scopes.list().map((scope) => scope.key), ['child', 'parent', 'root'])

  await parent.dispose()
  assert.equal(ctx.scopes.has('parent'), false)
  assert.equal(ctx.scopes.has('child'), false)
})

test('17) active() 只列有活动注册的作用域', async () => {
  const ctx = new Context()
  await ctx.use(ScopeRegistry)
  const busy = ctx.scopes.create('busy')
  const quiet = ctx.scopes.create('quiet')
  const release = busy.track()

  assert.deepEqual(ctx.scopes.active().map((scope) => scope.key), ['busy'])
  release()
  assert.deepEqual(ctx.scopes.active().map((scope) => scope.key), [])
  assert.equal(quiet.active, false)
})
test('ScopedLayers 合并全局与 scope 层', () => {
  const layers = new ScopedLayers<string>()
  const removeGlobal = layers.insert(undefined, 'a', 'global')
  const removeScoped = layers.insert('s', 'a', 'scoped')
  layers.insert('s', 'b', 'only-s')
  assert.equal(layers.get(undefined, 'a'), 'global')
  assert.equal(layers.get('s', 'a'), 'scoped')
  assert.deepEqual(layers.entries('s'), [['a', 'scoped'], ['b', 'only-s']])
  layers.insert('root', 'r', 'root')
  assert.equal(layers.getFor(['root', 's'], 'r'), 'root')
  assert.equal(layers.getFor(['root', 's'], 'a'), 'scoped')
  removeScoped()
  assert.equal(layers.get('s', 'a'), 'global')
  removeGlobal()
  assert.equal(layers.get(undefined, 'a'), undefined)
})