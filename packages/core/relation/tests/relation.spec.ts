/**
 * relation 包的契约测试：建边/删边、重复与非法输入、sub 单父与无环、disposer
 * 幂等、kind 过滤与方向、roots、agent 销毁清理、冻结排序。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import type { Agent, AgentDriver, AgentDriverHost, AgentHandle, AgentId } from '@new-harness/agent'
import RelationRegistry, { RelationError } from '../src/index.ts'
import type { Relation, RelationErrorCode } from '../src/index.ts'

/**
 * 给测试里的字符串打上 AgentId 品牌。
 * @param raw - 原始字符串。
 * @returns 带品牌的值。
 */
const agentId = (raw: string): AgentId => brandString<AgentId>(raw)

/** 测试驱动：启动后保持 idle，什么都不做。 */
class StubDriver implements AgentDriver {
  /**
   * agent 发布后调用。
   * @param _agent - 只读 agent 视图，测试不使用。
   * @param _host - driver host，测试不使用。
   */
  start(_agent: Agent, _host: AgentDriverHost): void {}
}

/** 测试宿主：根 context、agent 创建与清理。 */
interface App {
  /** 挂载了 `agents` 与 `relations` 的根 context。 */
  readonly ctx: Context
  /**
   * 按给定 id 创建一个真实 agent。
   * @param id - agent id 原文。
   * @returns 新 agent 的 handle。
   */
  create(id: string): Promise<AgentHandle>
  /**
   * 销毁单个 agent（幂等）。
   * @param id - 要销毁的 agent id。
   */
  dispose(id: AgentId): Promise<void>
  /** 销毁全部仍存活的 agent。 */
  disposeAll(): Promise<void>
}

/**
 * 建一个挂了 `agents` 与 `relations` service 的根 context，并注册 stub driver。
 * @returns 测试宿主。
 */
async function boot(): Promise<App> {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  ctx.agents.registerDriver(() => new StubDriver())
  await ctx.use(RelationRegistry)
  // 非内置 kind 必须先定义；测试用宽形状（多入边、允许成环）。
  ctx.relations.defineKind({ name: 'sub', cardinality: 'one', acyclic: true })
  ctx.relations.defineKind({ name: 'flow', cardinality: 'many', acyclic: true })
  ctx.relations.defineKind({ name: 'workflow', cardinality: 'many' })
  ctx.relations.defineKind({ name: 'x' })
  ctx.relations.defineKind({ name: 'y' })
  ctx.relations.defineKind({ name: 'zeta' })
  ctx.relations.defineKind({ name: 'alpha' })
  ctx.relations.defineKind({ name: 'review', cardinality: 'many' })
  ctx.relations.defineKind({ name: 'z' })
  const handles = new Map<AgentId, AgentHandle>()
  return {
    ctx,
    async create(id) {
      const handle = await ctx.agents.create({ id: agentId(id) })
      handles.set(handle.agent.id, handle)
      return handle
    },
    async dispose(id) {
      await handles.get(id)?.dispose()
      handles.delete(id)
    },
    async disposeAll() {
      for (const handle of handles.values()) await handle.dispose()
      handles.clear()
    },
  }
}

/**
 * 断言动作以指定错误码的 RelationError 失败。
 * @param action - 被测动作。
 * @param code - 期望的错误码。
 */
function assertCode(action: () => unknown, code: RelationErrorCode): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof RelationError)
    assert.equal(error.code, code)
    return true
  })
}

/**
 * 把一条边压成便于断言的字符串。
 * @param relation - 待展开的边。
 * @returns `from-[kind]->to` 形式。
 */
const shape = (relation: Relation): string => `${relation.from}-[${relation.kind}]->${relation.to}`

test('1) relate 建边，has/unrelate 往返，默认 kind 为 sub', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const relations = app.ctx.relations

  assert.equal(relations.has(a, b, 'sub'), false)
  assert.deepEqual(relations.relations(a), [])
  const remove = relations.relate(a, b, 'sub')
  assert.equal(relations.has(a, b, 'sub'), true)
  assert.equal(relations.has(a, b, 'sub'), true)
  assert.equal(relations.has(a, b, 'workflow'), false)

  const edges = relations.relations(a)
  assert.equal(edges.length, 1)
  assert.equal(edges[0].from, a)
  assert.equal(edges[0].to, b)
  assert.equal(edges[0].kind, 'sub')
  assert.equal(typeof edges[0].at, 'number')

  assert.equal(relations.unrelate(a, b, 'sub'), true)
  assert.equal(relations.has(a, b, 'sub'), false)
  assert.equal(relations.unrelate(a, b, 'sub'), false)
  remove()
  assert.equal(relations.has(a, b, 'sub'), false)
  await app.disposeAll()
})

test('2) 重复边抛 RELATION_DUPLICATE，且不产生第二条', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const relations = app.ctx.relations

  relations.relate(a, b, 'workflow')
  assertCode(() => relations.relate(a, b, 'workflow'), 'RELATION_DUPLICATE')
  assert.equal(relations.relations(a).length, 1)
  await app.disposeAll()
})

test('3) 自环与空端点被拒绝为 RELATION_INVALID', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const relations = app.ctx.relations

  assertCode(() => relations.relate(a, a, 'sub'), 'RELATION_INVALID')
  assertCode(() => relations.relate(agentId(''), b, 'sub'), 'RELATION_INVALID')
  assertCode(() => relations.relate(a, agentId(''), 'sub'), 'RELATION_INVALID')
  assert.deepEqual(relations.relations(a, { direction: 'both' }), [])
  await app.disposeAll()
})

test('4) 非法 kind（空串或含空白）被拒绝为 RELATION_INVALID', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const relations = app.ctx.relations

  assertCode(() => relations.relate(a, b, ''), 'RELATION_INVALID')
  assertCode(() => relations.relate(a, b, ' '), 'RELATION_INVALID')
  assertCode(() => relations.relate(a, b, ' sub'), 'RELATION_INVALID')
  assertCode(() => relations.relate(a, b, 'a b'), 'RELATION_INVALID')
  assertCode(() => relations.relate(a, b, 'x\ty'), 'RELATION_INVALID')
  assert.equal(relations.has(a, b, 'sub'), false)
  assert.deepEqual(relations.relations(a, { direction: 'both' }), [])
  await app.disposeAll()
})

test('5) sub 单父：第二个父抛 RELATION_PARENT_EXISTS，其它 kind 不受限', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const c = (await app.create('c3')).agent.id
  const relations = app.ctx.relations

  relations.relate(a, b, 'sub')
  assertCode(() => relations.relate(c, b, 'sub'), 'RELATION_PARENT_EXISTS')
  assert.equal(relations.has(c, b, 'sub'), false)
  assert.deepEqual(relations.parents(b), [a])

  // 同一父重复建立仍然是重复错误，而不是父冲突。
  assertCode(() => relations.relate(a, b, 'sub'), 'RELATION_DUPLICATE')

  relations.relate(c, b, 'workflow')
  assert.deepEqual(relations.parents(b, 'sub'), [a])
  assert.deepEqual(relations.parents(b, 'workflow'), [c])
  await app.disposeAll()
})

test('6) sub 成环抛 RELATION_CYCLE 且不落边，其它 kind 不受环约束', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const c = (await app.create('c3')).agent.id
  const relations = app.ctx.relations

  relations.relate(a, b, 'sub')
  relations.relate(b, c, 'sub')
  assertCode(() => relations.relate(c, a, 'sub'), 'RELATION_CYCLE')
  assert.equal(relations.has(c, a, 'sub'), false)
  assert.deepEqual(relations.roots('sub'), [a])

  // workflow 不参与单父与无环约束，反向边可以建立。
  const remove = relations.relate(c, a, 'workflow')
  assert.equal(relations.has(c, a, 'workflow'), true)
  remove()
  assert.equal(relations.has(c, a, 'workflow'), false)
  await app.disposeAll()
})

test('7) disposer 幂等；边被删除后不误删重建的新边', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const relations = app.ctx.relations

  const first = relations.relate(a, b, 'workflow')
  assert.equal(relations.unrelate(a, b, 'workflow'), true)
  const second = relations.relate(a, b, 'workflow')

  first()
  assert.equal(relations.has(a, b, 'workflow'), true)
  second()
  second()
  assert.equal(relations.has(a, b, 'workflow'), false)
  await app.disposeAll()
})

test('8) 非 sub kind 允许多父与同端点不同 kind，parents/children 去重', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const c = (await app.create('c3')).agent.id
  const relations = app.ctx.relations

  relations.relate(a, c, 'workflow')
  relations.relate(b, c, 'workflow')
  relations.relate(a, c, 'review')

  assert.equal(relations.has(a, c, 'workflow'), true)
  assert.equal(relations.has(a, c, 'review'), true)
  assert.deepEqual(relations.parents(c, 'workflow'), [a, b])
  assert.deepEqual(relations.parents(c, 'review'), [a])
  assert.deepEqual(relations.parents(c), [a, b])
  assert.deepEqual(relations.children(a), [c])
  assert.deepEqual(relations.children(a, 'review'), [c])
  await app.disposeAll()
})

test('9) kind 过滤与 direction 查询', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const c = (await app.create('c3')).agent.id
  const d = (await app.create('d4')).agent.id
  const relations = app.ctx.relations

  relations.relate(a, b, 'sub')
  relations.relate(c, a, 'workflow')
  relations.relate(d, a, 'review')

  assert.deepEqual(relations.relations(a).map(shape), ['a1-[sub]->b2'])
  assert.deepEqual(
    relations.relations(a, { direction: 'in' }).map(shape).sort(),
    ['c3-[workflow]->a1', 'd4-[review]->a1'].sort(),
  )
  assert.equal(relations.relations(a, { direction: 'both' }).length, 3)
  assert.deepEqual(relations.relations(a, { kind: 'review', direction: 'both' }).map(shape), [
    'd4-[review]->a1',
  ])
  // 默认方向只看从锚点出发的边。
  assert.deepEqual(relations.relations(b).map(shape), [])
  assert.deepEqual(relations.relations(b, { direction: 'in' }).map(shape), ['a1-[sub]->b2'])
  await app.disposeAll()
})

test('10) parents/children 按字符串升序去重', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const c = (await app.create('c3')).agent.id
  const d = (await app.create('d4')).agent.id
  const relations = app.ctx.relations

  relations.relate(a, c, 'x')
  relations.relate(b, c, 'x')
  relations.relate(a, c, 'y')
  assert.deepEqual(relations.parents(c, 'x'), [a, b])
  assert.deepEqual(relations.parents(c), [a, b])

  relations.relate(c, d, 'y')
  relations.relate(c, b, 'z')
  assert.deepEqual(relations.children(c, 'y'), [d])
  assert.deepEqual(relations.children(c), [b, d])
  await app.disposeAll()
})

test('11) roots 默认 sub、可指定 kind，且只列活跃 agent', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const c = (await app.create('c3')).agent.id
  const d = (await app.create('d4')).agent.id
  const ghost = agentId('ghost')
  const relations = app.ctx.relations

  relations.relate(a, b, 'sub')
  relations.relate(a, c, 'workflow')
  relations.relate(a, ghost, 'workflow')

  assert.deepEqual(relations.roots('sub'), [a, c, d])
  assert.deepEqual(relations.roots('sub'), [a, c, d])
  assert.deepEqual(relations.roots('workflow'), [a, b, d])

  await app.dispose(b)
  assert.deepEqual(relations.roots('sub'), [a, c, d])
  await app.disposeAll()
})

test('12) agent 销毁时清掉它作为起点或终点的全部边', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const c = (await app.create('c3')).agent.id
  const relations = app.ctx.relations

  relations.relate(a, b, 'sub')
  relations.relate(b, c, 'sub')
  relations.relate(a, c, 'workflow')

  await app.dispose(b)
  assert.equal(relations.has(a, b, 'sub'), false)
  assert.equal(relations.has(b, c, 'sub'), false)
  assert.equal(relations.has(a, c, 'workflow'), true)
  assert.deepEqual(relations.relations(a, { direction: 'both' }).map(shape), ['a1-[workflow]->c3'])
  assert.deepEqual(relations.roots('sub'), [a, c])

  // 同 id 重建的 agent 不会带回旧边。
  const reborn = (await app.create('b2')).agent.id
  assert.equal(reborn, b)
  assert.equal(relations.has(a, reborn, 'sub'), false)
  assert.deepEqual(relations.roots('sub'), [a, b, c])
  await app.disposeAll()
})

test('13) relations 按 (at, kind, from, to) 排序并冻结', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const c = (await app.create('c3')).agent.id
  const relations = app.ctx.relations

  const realNow = Date.now
  let edges: readonly Relation[] = []
  try {
    // 固定时间戳，让排序退化到 kind/from/to 的字符串序。
    Date.now = () => 1000
    relations.relate(a, b, 'zeta')
    relations.relate(a, c, 'alpha')
    relations.relate(a, b, 'alpha')
    relations.relate(b, c, 'alpha')
    edges = relations.relations(a)
  } finally {
    Date.now = realNow
  }

  assert.deepEqual(edges.map(shape), [
    'a1-[alpha]->b2',
    'a1-[alpha]->c3',
    'a1-[zeta]->b2',
  ])
  assert.ok(Object.isFrozen(edges))
  for (const edge of edges) assert.equal(edge.at, 1000)
  await app.disposeAll()
})

test('14) has/unrelate 在非默认 kind 上保真', async () => {
  const app = await boot()
  const a = (await app.create('a1')).agent.id
  const b = (await app.create('b2')).agent.id
  const relations = app.ctx.relations

  relations.relate(a, b, 'workflow')
  assert.equal(relations.has(a, b, 'sub'), false)
  assert.equal(relations.unrelate(a, b, 'sub'), false)
  assert.equal(relations.has(a, b, 'workflow'), true)
  assert.equal(relations.unrelate(a, b, 'workflow'), true)
  assert.equal(relations.has(a, b, 'workflow'), false)
  await app.disposeAll()
})

test('15) kind 定义：未定义拒绝，定义后可用，disposer 还原', async () => {
  const app = await boot()
  const a = (await app.create('k1')).agent.id
  const b = (await app.create('k2')).agent.id
  const relations = app.ctx.relations

  assertCode(() => relations.relate(a, b, 'unknown-kind'), 'RELATION_UNKNOWN_KIND')

  const dispose = relations.defineKind({ name: 'unknown-kind', description: '临时定义' })
  relations.relate(a, b, 'unknown-kind')
  assert.equal(relations.has(a, b, 'unknown-kind'), true)
  const names = relations.kinds().map((kind) => kind.name)
  assert.ok(names.includes('sub'))
  assert.ok(names.includes('flow'))
  assert.ok(names.includes('unknown-kind'))

  dispose()
  assert.equal(relations.has(a, b, 'unknown-kind'), true, '已建立的边不随定义撤销')
  assertCode(() => relations.relate(a, b, 'unknown-kind'), 'RELATION_UNKNOWN_KIND')
})

test('16) 基数：one 只允许单父，many 允许多父', async () => {
  const app = await boot()
  const a = (await app.create('c1')).agent.id
  const b = (await app.create('c2')).agent.id
  const c = (await app.create('c3')).agent.id
  const relations = app.ctx.relations

  relations.defineKind({ name: 'owns', cardinality: 'one' })
  relations.relate(a, c, 'owns')
  assertCode(() => relations.relate(b, c, 'owns'), 'RELATION_PARENT_EXISTS')

  relations.relate(a, c, 'flow')
  relations.relate(b, c, 'flow')
  assert.deepEqual(relations.parents(c, 'flow'), [a, b])
})

test('17) 无环按 kind 定义生效', async () => {
  const app = await boot()
  const a = (await app.create('d1')).agent.id
  const b = (await app.create('d2')).agent.id
  const relations = app.ctx.relations

  relations.relate(a, b, 'flow')
  assertCode(() => relations.relate(b, a, 'flow'), 'RELATION_CYCLE')

  relations.relate(a, b, 'workflow')
  relations.relate(b, a, 'workflow')
  assert.equal(relations.has(b, a, 'workflow'), true)
})

test('18) metadata 被保存并冻结，查询可见', async () => {
  const app = await boot()
  const a = (await app.create('e1')).agent.id
  const b = (await app.create('e2')).agent.id
  const relations = app.ctx.relations
  const metadata = { role: 'worker', label: 'delegate' }

  relations.relate(a, b, 'sub', { metadata })
  const [relation] = relations.relations(a)
  assert.deepEqual(relation.metadata, metadata)
  assert.ok(Object.isFrozen(relation.metadata))
  assert.ok(Object.isFrozen(relation))
  assert.equal(relations.relations(a, { kind: 'sub' }).length, 1)
})

test('19) relation/related 与 relation/unrelated 事件与边生命周期一致', async () => {
  const app = await boot()
  const a = (await app.create('f1')).agent.id
  const b = (await app.create('f2')).agent.id
  const relations = app.ctx.relations
  const events: string[] = []
  app.ctx.on('relation/related', (relation) => events.push(`+${relation.from}->${relation.to}`))
  app.ctx.on('relation/unrelated', (relation) => events.push(`-${relation.from}->${relation.to}`))

  const remove = relations.relate(a, b, 'sub')
  remove()
  remove()
  relations.relate(a, b, 'sub')
  relations.unrelate(a, b, 'sub')

  assert.deepEqual(events, [`+${a}->${b}`, `-${a}->${b}`, `+${a}->${b}`, `-${a}->${b}`])
})

test('20) ancestors/descendants 沿 kind 遍历且不含自身', async () => {
  const app = await boot()
  const root = (await app.create('g1')).agent.id
  const mid = (await app.create('g2')).agent.id
  const leaf = (await app.create('g3')).agent.id
  const relations = app.ctx.relations

  relations.relate(root, mid, 'sub')
  relations.relate(mid, leaf, 'sub')

  assert.deepEqual(relations.descendants(root, 'sub'), [mid, leaf])
  assert.deepEqual(relations.ancestors(leaf, 'sub'), [root, mid])
  assert.deepEqual(relations.descendants(mid, 'sub'), [leaf])
  assert.deepEqual(relations.ancestors(root, 'sub'), [])
})
test('21) relation 核心不内置任何关系类型', async () => {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  ctx.agents.registerDriver(() => new StubDriver())
  await ctx.use(RelationRegistry)

  assert.deepEqual(ctx.relations.kinds(), [])
  const a = (await ctx.agents.create({ id: agentId('h1') })).agent.id
  const b = (await ctx.agents.create({ id: agentId('h2') })).agent.id
  assertCode(() => ctx.relations.relate(a, b, 'sub'), 'RELATION_UNKNOWN_KIND')
})