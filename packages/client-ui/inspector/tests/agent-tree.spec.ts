/**
 * buildAgentTree 的纯逻辑契约：正常树、多根、孤立、环、重复、深度不一致与空列表。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildAgentTree } from '../src/agent-tree.ts'
import type { AgentTreeInput } from '../src/agent-tree.ts'

/**
 * 造一行子代理。
 * @param childId - 子 id。
 * @param parentId - 父 id。
 * @param overrides - 覆盖字段。
 * @returns 行。
 */
function agent(childId: string, parentId: string, overrides: Partial<AgentTreeInput> = {}): AgentTreeInput {
  return { childId, parentId, name: childId, depth: 1, ...overrides }
}

test('1) 正常树：根 + 两层子节点，兄弟按 name/childId 稳定排序', () => {
  const tree = buildAgentTree([
    agent('root', 'main', { name: 'Root', depth: 1 }),
    agent('beta', 'root', { name: 'Beta', depth: 2 }),
    agent('alpha', 'root', { name: 'Alpha', depth: 2 }),
    agent('alpha-2', 'root', { name: 'Alpha', depth: 2 }),
  ])
  assert.equal(tree.roots.length, 1)
  const root = tree.roots[0]!
  assert.equal(root.agent.childId, 'root')
  assert.equal(root.depth, 1)
  assert.deepEqual(root.children.map((child) => child.agent.childId), ['alpha', 'alpha-2', 'beta'])
  assert.deepEqual(root.children.map((child) => child.depth), [2, 2, 2])
  // 顶层子代理的父（main）不在列表里：作为根处理并记录 orphan。
  assert.deepEqual(tree.issues.map((issue) => `${issue.kind}:${issue.childId}`), ['orphan:root'])
})

test('2) 多根：全部保留并按 name 排序，子节点分别归属', () => {
  const tree = buildAgentTree([
    agent('z', 'main', { name: 'Zeta' }),
    agent('a', 'main', { name: 'Alpha' }),
    agent('z-child', 'z', { name: 'Child', depth: 2 }),
  ])
  assert.deepEqual(tree.roots.map((root) => root.agent.childId), ['a', 'z'])
  assert.equal(tree.roots[1]?.children.length, 1)
  assert.equal(tree.roots[1]?.children[0]?.agent.childId, 'z-child')
  assert.deepEqual(tree.issues.map((issue) => issue.kind), ['orphan', 'orphan'])
})

test('3) 孤立：父不在列表时作为根保留，子节点仍能挂上', () => {
  const tree = buildAgentTree([
    agent('lost', 'ghost', { name: 'Lost', depth: 3 }),
    agent('child', 'lost', { name: 'Child', depth: 4 }),
  ])
  assert.equal(tree.roots.length, 1)
  assert.equal(tree.roots[0]?.agent.childId, 'lost')
  assert.equal(tree.roots[0]?.depth, 3)
  assert.equal(tree.roots[0]?.children[0]?.agent.childId, 'child')
  assert.equal(tree.roots[0]?.children[0]?.depth, 4)
  assert.deepEqual(tree.issues.map((issue) => `${issue.kind}:${issue.childId}`), ['orphan:lost'])
})

test('4) 环：断开环里最小 childId 的父边，所有节点都出现在树里，不无限递归', () => {
  const tree = buildAgentTree([
    agent('a', 'b', { name: 'A', depth: 1 }),
    agent('b', 'a', { name: 'B', depth: 1 }),
  ])
  assert.equal(tree.roots.length, 1)
  assert.equal(tree.roots[0]?.agent.childId, 'a')
  assert.equal(tree.roots[0]?.children[0]?.agent.childId, 'b')
  assert.deepEqual(tree.issues.filter((issue) => issue.kind === 'cycle').map((issue) => issue.childId), ['a', 'b'])
  assert.ok(tree.issues.some((issue) => issue.kind === 'depth-mismatch'))
  const seen: string[] = []
  const walk = (node: { agent: AgentTreeInput; children: readonly unknown[] }): void => {
    seen.push(node.agent.childId)
    for (const child of node.children as Array<{ agent: AgentTreeInput; children: readonly unknown[] }>) walk(child)
  }
  for (const root of tree.roots) walk(root)
  assert.deepEqual(seen.sort(), ['a', 'b'])
})

test('5) 重复 childId：保留第一条，其余记 duplicate，不重复进树', () => {
  const tree = buildAgentTree([
    agent('dup', 'main', { name: 'First' }),
    agent('dup', 'main', { name: 'Second' }),
  ])
  assert.equal(tree.roots.length, 1)
  assert.equal(tree.roots[0]?.agent.name, 'First')
  assert.equal(tree.issues.filter((issue) => issue.kind === 'duplicate').length, 1)
})

test('6) 深度不一致：以 parentId 推导为准并记录 issue', () => {
  const tree = buildAgentTree([
    agent('root', 'main', { depth: 1 }),
    agent('child', 'root', { name: 'Child', depth: 9 }),
  ])
  assert.equal(tree.roots[0]?.children[0]?.depth, 2)
  const mismatch = tree.issues.find((issue) => issue.kind === 'depth-mismatch')
  assert.equal(mismatch?.childId, 'child')
  assert.match(mismatch?.message ?? '', /声明 depth 9 与 parentId 推导的 2 不一致/)
})

test('7) parentId 指向自身：断成根并记录 self-parent', () => {
  const tree = buildAgentTree([agent('self', 'self', { name: 'Self', depth: 2 })])
  assert.equal(tree.roots.length, 1)
  assert.equal(tree.roots[0]?.agent.childId, 'self')
  assert.deepEqual(tree.issues.map((issue) => issue.kind), ['self-parent'])
})

test('8) 空列表：没有根也没有异常', () => {
  assert.deepEqual(buildAgentTree([]), { roots: [], issues: [] })
})

test('9) 父链中间节点的声明深度不一致也会逐条报告', () => {
  const tree = buildAgentTree([
    agent('root', 'main', { depth: 1 }),
    agent('mid', 'root', { name: 'Mid', depth: 5 }),
    agent('leaf', 'mid', { name: 'Leaf', depth: 3 }),
  ])
  assert.equal(tree.roots[0]?.children[0]?.depth, 2)
  assert.equal(tree.roots[0]?.children[0]?.children[0]?.depth, 3)
  const mismatches = tree.issues.filter((issue) => issue.kind === 'depth-mismatch').map((issue) => issue.childId)
  assert.deepEqual(mismatches, ['mid'])
})
