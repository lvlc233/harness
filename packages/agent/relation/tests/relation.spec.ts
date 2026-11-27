/**
 * 归属图的契约测试：边的建立与顺序、派生查询、形状校验、释放与事件。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { brandString } from '@new-harness/brand'
import type { AgentId } from '@new-harness/agent'
import AgentRelationRegistry, { AgentRelationError } from '../src/index.ts'
import type { AgentRelation } from '../src/index.ts'

/**
 * 用字符串造一个 agent 身份；本包不需要真实的 agent。
 * @param name - 任意稳定名字。
 * @returns 带 AgentId 品牌的字符串。
 */
function agent(name: string): AgentId {
  return brandString<AgentId>(name)
}

/**
 * 挂载归属图。
 * @returns 装有 `ctx.agentRelations` 的 context。
 */
async function boot(): Promise<Context> {
  const ctx = new Context()
  await ctx.use(AgentRelationRegistry)
  return ctx
}

/**
 * 断言一次 link 以指定错误码被拒绝。
 * @param action - 触发连接的动作。
 * @param code - 期望的错误码。
 */
function assertCode(action: () => unknown, code: string): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof AgentRelationError)
    assert.equal(error.code, code)
    return true
  })
}

test('1) link 写入边，parentOf/childrenOf 按建立顺序返回', async () => {
  const ctx = await boot()
  const root = agent('root')
  const first = agent('first')
  const second = agent('second')
  ctx.agentRelations.link(root, first)
  ctx.agentRelations.link(root, second)

  assert.equal(ctx.agentRelations.parentOf(first), root)
  assert.equal(ctx.agentRelations.parentOf(second), root)
  assert.equal(ctx.agentRelations.parentOf(root), undefined)
  assert.deepEqual(ctx.agentRelations.childrenOf(root), [first, second])
  assert.deepEqual(ctx.agentRelations.childrenOf(first), [])
  assert.ok(Object.isFrozen(ctx.agentRelations.childrenOf(root)))
  assert.equal(ctx.agentRelations.relations().length, 2)
  await ctx.fiber.dispose()
})

test('2) 深度、祖先与后代是派生量', async () => {
  const ctx = await boot()
  const a = agent('a')
  const b = agent('b')
  const c = agent('c')
  const d = agent('d')
  ctx.agentRelations.link(a, b)
  ctx.agentRelations.link(a, c)
  ctx.agentRelations.link(b, d)

  assert.equal(ctx.agentRelations.depthOf(a), 0)
  assert.equal(ctx.agentRelations.depthOf(b), 1)
  assert.equal(ctx.agentRelations.depthOf(d), 2)
  assert.deepEqual(ctx.agentRelations.ancestorsOf(d), [b, a])
  assert.deepEqual(ctx.agentRelations.ancestorsOf(a), [])
  assert.deepEqual(ctx.agentRelations.descendantsOf(a), [b, d, c])
  assert.deepEqual(ctx.agentRelations.descendantsOf(d), [])
  assert.ok(Object.isFrozen(ctx.agentRelations.ancestorsOf(d)))
  assert.ok(Object.isFrozen(ctx.agentRelations.descendantsOf(a)))
  await ctx.fiber.dispose()
})

test('3) 自环、重复父、成环都被拒绝', async () => {
  const ctx = await boot()
  const a = agent('a')
  const b = agent('b')
  const c = agent('c')
  const registry = ctx.agentRelations

  assertCode(() => registry.link(a, a), 'RELATION_SELF')

  registry.link(a, b)
  // 同一个父重复连接、以及换一个父连接，都拒绝。
  assertCode(() => registry.link(a, b), 'RELATION_DUPLICATE_PARENT')
  assertCode(() => registry.link(c, b), 'RELATION_DUPLICATE_PARENT')

  registry.link(b, c)
  assertCode(() => registry.link(c, a), 'RELATION_CYCLE')
  assert.equal(registry.parentOf(a), undefined)
  assert.equal(registry.relations().length, 2)
  await ctx.fiber.dispose()
})

test('4) disposer 幂等，linked/unlinked 各只发一次', async () => {
  const ctx = await boot()
  const parent = agent('parent')
  const child = agent('child')
  const linked: AgentRelation[] = []
  const unlinked: AgentRelation[] = []
  ctx.on('agent-relation/linked', (relation) => linked.push(relation))
  ctx.on('agent-relation/unlinked', (relation) => unlinked.push(relation))

  const release = ctx.agentRelations.link(parent, child)
  assert.equal(linked.length, 1)
  assert.equal(linked[0]?.parent, parent)
  assert.equal(linked[0]?.child, child)
  assert.equal(linked[0]?.kind, 'owner')

  release()
  release()
  assert.equal(unlinked.length, 1)
  assert.equal(unlinked[0], linked[0])
  await ctx.fiber.dispose()
})

test('5) meta 原样保存', async () => {
  const ctx = await boot()
  const meta = Object.freeze({ activation: 'activation-1', provider: 'stub' })
  ctx.agentRelations.link(agent('parent'), agent('child'), meta)
  const [relation] = ctx.agentRelations.relations()
  assert.ok(relation)
  assert.equal(relation.meta, meta)
  assert.equal(relation.meta?.activation, 'activation-1')
  await ctx.fiber.dispose()
})

test('6) 释放后查询清空，子可以重新挂到别的父', async () => {
  const ctx = await boot()
  const a = agent('a')
  const b = agent('b')
  const registry = ctx.agentRelations

  const release = registry.link(a, b, { note: 'temporary' })
  release()
  assert.equal(registry.parentOf(b), undefined)
  assert.deepEqual(registry.childrenOf(a), [])
  assert.equal(registry.depthOf(b), 0)
  assert.deepEqual(registry.ancestorsOf(b), [])
  assert.deepEqual(registry.descendantsOf(a), [])
  assert.deepEqual(registry.relations(), [])

  registry.link(b, a)
  assert.equal(registry.parentOf(a), b)
  assert.equal(registry.depthOf(a), 1)
  await ctx.fiber.dispose()
})

test('7) 旧 disposer 不会摘掉后来建立的边', async () => {
  const ctx = await boot()
  const a = agent('a')
  const b = agent('b')
  const c = agent('c')
  const registry = ctx.agentRelations

  const releaseOld = registry.link(a, c)
  releaseOld()
  const releaseNew = registry.link(b, c)
  releaseOld()
  assert.equal(registry.parentOf(c), b)
  releaseNew()
  assert.equal(registry.parentOf(c), undefined)
  await ctx.fiber.dispose()
})
